import { BlacklistDecodeError, quarantineBlacklistDecodeFailure } from "../../lib/blacklist/decode-quarantine";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { decodeBlacklistEvmPayload } from "../../lib/blacklist/evm-payload";
import {
  blockHashesForLogs,
  fetchAlchemyLogs,
  getAlchemyBlockNumber,
  resolveBlockTimestamps,
  type AlchemyLogsFetchResult,
  type AlchemyTopicFilter,
} from "../../lib/alchemy-logs";
import { throwIfAborted } from "../../lib/abort";
import {
  getBlacklistEventByTopic,
  getBlacklistTopicQueries,
  type BlacklistTopicQuery,
  type ContractEventConfig,
} from "../../lib/blacklist-contracts";
import type { BlacklistEventType } from "@shared/types/blacklist";
import { getNominalBlockIntervalSec, resolveChainId } from "@shared/types/chain-identity";
import { getChainRpc, logScanRpcEndpoints, type ChainRpcConfig, type RpcEndpoint } from "../../lib/chain-registry";
import {
  fetchEvmLogsForTopicWithCompleteness,
  MAX_RECURSION_DEPTH,
  type EtherscanLogEntry,
  type RateLimitedFetch,
} from "../../lib/evm-logs";
import {
  BLACKLIST_INDEX_REREAD_SEC,
  buildBlacklistRow,
  EXPLORER_PRIMARY_CHAIN_IDS,
  shouldPreferRpcLogScan,
  type BlacklistRow,
  type BlacklistScanCoverageOutcome,
} from "../../lib/blacklist/shared";
export { EXPLORER_PRIMARY_CHAIN_IDS, shouldPreferRpcLogScan };
import {
  blacklistRuntimeBudgetReached,
  blacklistShouldStopBeforeNextConfig,
  blacklistSubrequestBudgetReached,
  type BlacklistRunBudget,
} from "../../lib/blacklist/run-budget";

const INDEXING_SAFETY_SEC = 15 * 60;
/** Unreviewed chains keep the historical 2 s assumption for the safe-head margin. */
const UNKNOWN_CHAIN_BLOCK_INTERVAL_SEC = 2;

/** Safe per-call eth_getLogs block span for EVM chains without an explicit override. */
export const DEFAULT_RPC_LOG_SCAN_WINDOW = { alchemy: 10_000, fallback: 10_000 } as const;

/** Explorer scans are normally cursor-to-safe-head. Arbitrum is explicitly
 * bounded because its high block height makes an accidental genesis-to-head
 * query both slow and difficult to prove complete. */
export const EXPLORER_LOG_SCAN_WINDOWS: Readonly<Record<string, number>> = {
  arbitrum: 25_000_000,
};
/** Per-chain `eth_getLogs` windows. Gnosis is capped at 9_000 because dRPC's free
 *  tier rejects any range > 10_000 blocks (verified 2026-04-17). */
export const RPC_LOG_SCAN_WINDOWS: Record<string, { alchemy: number; fallback: number }> = {
  arbitrum: { alchemy: 25_000_000, fallback: 250_000 },
  base: { alchemy: 500_000, fallback: 50_000 },
  optimism: { alchemy: 500_000, fallback: 50_000 },
  avalanche: { alchemy: 250_000, fallback: 2_000 },
  bsc: { alchemy: 250_000, fallback: 50_000 },
  gnosis: { alchemy: 9_000, fallback: 9_000 },
};

/** Serial catch-up on admitted Dwellir log endpoints; splits share this call cap. */
const DWELLIR_CATCH_UP_MAX_CALLS = 600;
/** Calls admitted unconditionally; calls beyond this must leave the reserves below intact. */
const DWELLIR_CATCH_UP_BASE_CALLS = 100;
/** Subrequests and runtime kept for configs still queued behind an extended catch-up. */
const DWELLIR_CATCH_UP_SUBREQUEST_RESERVE = 300;
const DWELLIR_CATCH_UP_RUNTIME_RESERVE_MS = 240_000;

function dwellirCatchUpReserveReached(runBudget: BlacklistRunBudget): boolean {
  const { count, limit } = runBudget.subrequestBudget;
  return limit - count <= DWELLIR_CATCH_UP_SUBREQUEST_RESERVE
    || Date.now() + DWELLIR_CATCH_UP_RUNTIME_RESERVE_MS >= runBudget.deadlineMs;
}

type EvmLogLike = Pick<
  EtherscanLogEntry,
  "address" | "topics" | "data" | "blockNumber" | "transactionHash" | "logIndex"
> & {
  timeStamp?: string;
  removed?: boolean;
  blockHash?: string;
  transactionIndex?: string;
};

const EVM_HASH = /^0x[0-9a-f]{64}$/i;
function isHexQuantity(value: unknown): boolean {
  return typeof value === "string" && /^0x[0-9a-f]+$/i.test(value) && Number.isSafeInteger(Number(value));
}

function isLogIndex(value: unknown, rpc = false): boolean {
  return isHexQuantity(value) || (!rpc && typeof value === "string" && /^[0-9]+$/.test(value) && Number.isSafeInteger(Number(value)));
}

function bindIdentity<K, V>(map: Map<K, V>, key: K, value: V): boolean {
  if (map.has(key)) return map.get(key) === value;
  map.set(key, value);
  return true;
}

// A provider identity conflict invalidates the range, even after repeated observations.
// Only isolated malformed rows can enter the bounded retry/quarantine path.
function createLogAdmission(config: ContractEventConfig) {
  const emitter = config.contractAddress.toLowerCase();
  const byId = new Map<string, EvmLogLike>();
  const positions = new Map<string, string>();
  const hashes = new Map<number, string>();
  const transactionPositions = new Map<string, string>();
  const transactionHashes = new Map<string, string>();
  const rejectedById = new Map<string, number>();

  // Even a rejected explorer row can supply usable identity evidence. Never
  // decode it or let it consume the valid copy in the deduplication map.
  function observe(log: Partial<Record<keyof EvmLogLike, unknown>>, rejected: boolean): boolean {
    if (!isHexQuantity(log.blockNumber)) return true;
    const block = Number(log.blockNumber);
    if (typeof log.blockHash === "string" && EVM_HASH.test(log.blockHash)
      && !bindIdentity(hashes, block, log.blockHash.toLowerCase())) return false;
    if (typeof log.transactionHash !== "string" || !EVM_HASH.test(log.transactionHash)) return true;
    const tx = log.transactionHash.toLowerCase();
    if (isHexQuantity(log.transactionIndex)) {
      const position = `${block}:${Number(log.transactionIndex)}`;
      if (!bindIdentity(transactionPositions, tx, position) || !bindIdentity(transactionHashes, position, tx)) return false;
    }
    if (!isLogIndex(log.logIndex)) return true;
    const index = Number(log.logIndex);
    const id = `${tx}:${index}`;
    if (!bindIdentity(positions, `${block}:${index}`, id)) return false;
    return rejected ? !byId.has(id) && bindIdentity(rejectedById, id, block) : !rejectedById.has(id);
  }

  function admit<T extends EvmLogLike>(
    logs: T[], request?: { from: number; to: number; queries: readonly BlacklistTopicQuery[]; rpc: boolean },
  ): { logs: T[]; invalid?: undefined } | { invalid: T } {
    const unique: T[] = [];
    for (const log of logs) {
      const block = Number(log.blockNumber);
      const index = Number(log.logIndex);
      if (typeof log.address !== "string" || log.address.toLowerCase() !== emitter
        || typeof log.transactionHash !== "string" || !EVM_HASH.test(log.transactionHash) || !isHexQuantity(log.blockNumber)
        || (log.blockHash !== undefined && (typeof log.blockHash !== "string" || !EVM_HASH.test(log.blockHash)))
        || (log.removed !== undefined && log.removed !== false)
        || (request?.rpc && (log.removed !== false || !log.blockHash || !isHexQuantity(log.transactionIndex)))
        || !isLogIndex(log.logIndex, request?.rpc)
        || (request && (block < request.from || block > request.to
          || !request.queries.some((query) => query.topicHash === log.topics[0]?.toLowerCase())))) {
        return { invalid: log };
      }
      if (!observe(log, false)) return { invalid: log };
      const id = `${log.transactionHash.toLowerCase()}:${index}`;
      const previous = byId.get(id);
      if (previous) {
        if (Number(previous.blockNumber) !== block || previous.data.toLowerCase() !== log.data.toLowerCase()
          || previous.topics.length !== log.topics.length
          || previous.topics.some((topic, i) => topic.toLowerCase() !== log.topics[i]?.toLowerCase())
          || previous.blockHash?.toLowerCase() !== log.blockHash?.toLowerCase()
          || Number(previous.transactionIndex ?? -1) !== Number(log.transactionIndex ?? -1)
          || Number(previous.timeStamp ?? -1) !== Number(log.timeStamp ?? -1)) {
          return { invalid: log };
        }
        continue;
      }
      byId.set(id, log);
      unique.push(log);
    }
    return { logs: unique };
  }
  return { admit, observe };
}

type RpcLogTarget = {
  rpcUrl: string;
  endpoint: RpcEndpoint;
  chainHead: number;
  scanWindowBlocks: number | null;
};

/** Which column of `RPC_LOG_SCAN_WINDOWS` bounds a candidate's scan range. */
type RpcLogWindowClass = "alchemy" | "fallback";

type RpcLogCandidate = {
  url: string;
  endpoint: RpcEndpoint;
  windowClass: RpcLogWindowClass;
};

/**
 * Registry log-scan endpoints in failover order, including only reviewed,
 * admitted Dwellir log chains. Preserve metadata through the physical scan.
 */
function getRpcLogCandidates(
  chainId: string,
  chainRpcs?: Map<string, ChainRpcConfig>,
): RpcLogCandidate[] {
  if (!chainRpcs) return [];
  const rpc = getChainRpc(chainRpcs, chainId);
  if (!rpc || rpc.type !== "evm") return [];
  return logScanRpcEndpoints(rpc)
    .filter((endpoint) => endpoint.url.length > 0)
    .map((endpoint) => ({
      url: endpoint.url,
      endpoint,
      // Each incumbent retains its own window even after a Dwellir-first attempt.
      windowClass: endpoint.operator === "alchemy" ? "alchemy" : "fallback",
    }));
}

export interface FetchEvmEventsIncrementalResult {
  rows: BlacklistRow[];
  maxBlock: number;
  apiError: boolean;
  chainHead: number | null;
  usedRpcLogs: boolean;
  scannedToBlock: number | null;
  safeHead: number | null;
  incomplete: boolean;
  coverageOutcome: BlacklistScanCoverageOutcome;
  topicCount: number;
  coveredTopicCount: number;
  providerCalls: number;
  maxSplitDepth: number;
  failureSamples: string[];
}

function nominalBlocks(evmChainId: number, seconds: number): number {
  const chainId = resolveChainId(evmChainId);
  const blockTime = (chainId ? getNominalBlockIntervalSec(chainId) : null) ?? UNKNOWN_CHAIN_BLOCK_INTERVAL_SEC;
  return Math.ceil(seconds / blockTime);
}

export function getEvmSafeHead(evmChainId: number, chainHead: number): number {
  return Math.max(0, chainHead - nominalBlocks(evmChainId, INDEXING_SAFETY_SEC));
}



function buildEvmBlacklistRow(
  config: ContractEventConfig,
  log: EvmLogLike,
  affectedAddress: string,
  amount: number | null,
  blockNumber: number,
  timestamp: number,
  rowSuffix = "",
  eventTypeOverride?: BlacklistEventType,
): BlacklistRow | null {
  const eventDef = getBlacklistEventByTopic(config, log.topics[0], log.topics);
  if (!eventDef) return null;
  const eventType = eventTypeOverride ?? eventDef.eventType;

  return buildBlacklistRow({
    id: `${config.chain.chainId}-${log.transactionHash.toLowerCase()}-0x${Number(log.logIndex).toString(16)}${rowSuffix}`,
    stablecoin: config.stablecoin,
    chain: config.chain,
    eventType,
    address: affectedAddress,
    amount,
    txHash: log.transactionHash.toLowerCase(),
    blockNumber,
    timestamp,
    contractAddress: config.contractAddress,
    configKey: config.configKey,
    eventSignature: eventDef.signature,
    eventTopic0: log.topics[0] ?? null,
  });
}


type ParsedEvmLogs = {
  rows: BlacklistRow[];
  coverageCeiling: number | null;
  failures: { log: EvmLogLike; reason: BlacklistDecodeError["reason"] }[];
};

export function parseEvmLogsWithCoverage(
  config: ContractEventConfig,
  logs: EvmLogLike[],
  blockTimestamps?: Map<number, number>,
): ParsedEvmLogs {
  const admitted = createLogAdmission(config).admit(logs);
  if (admitted.invalid) {
    return { rows: [], coverageCeiling: -1, failures: [{ log: admitted.invalid, reason: "invalid-log-identity" }] };
  }
  return decodeEvmLogs(config, admitted.logs, blockTimestamps);
}

function decodeEvmLogs(
  config: ContractEventConfig, logs: EvmLogLike[], blockTimestamps?: Map<number, number>,
): ParsedEvmLogs {
  const rows: BlacklistRow[] = [];
  const failures: ParsedEvmLogs["failures"] = [];
  let droppedForTimestamp = 0;
  let coverageCeiling: number | null = null;
  for (const log of logs) {
    const topic0 = log.topics[0]?.toLowerCase();
    const eventDef = getBlacklistEventByTopic(config, topic0, log.topics);
    if (!eventDef) {
      const hasMissingOrMalformedIndexedFilter = topic0 != null && config.events.some((event) => {
        if (event.topicHash !== topic0 || !event.indexedTopicFilter) return false;
        const actual = log.topics[event.indexedTopicFilter.index];
        return typeof actual !== "string" || !/^0x[0-9a-f]{64}$/i.test(actual);
      });
      if (!hasMissingOrMalformedIndexedFilter) continue;
      failures.push({ log, reason: "invalid-log-identity" });
      const block = Number(log.blockNumber);
      const ceiling = Number.isSafeInteger(block) ? block - 1 : -1;
      coverageCeiling = coverageCeiling == null ? ceiling : Math.min(coverageCeiling, ceiling);
      continue;
    }
    try {
    const blockNumber = Number(log.blockNumber);
    const timestamp = blockTimestamps ? blockTimestamps.get(blockNumber) : Number(log.timeStamp);
    if (timestamp == null || !Number.isSafeInteger(timestamp) || timestamp <= 0) {
      droppedForTimestamp++;
      coverageCeiling = Math.min(coverageCeiling ?? Infinity, blockNumber - 1);
      continue;
    }

    const payload = decodeBlacklistEvmPayload(eventDef, log, config.decimals);
    if (Array.isArray(payload.address)) {
      const addresses = payload.address;
      addresses.forEach((affectedAddress, index) => {
        const row = buildEvmBlacklistRow(
          config,
          log,
          affectedAddress,
          null,
          blockNumber,
          timestamp,
          `-${index}`,
          payload.eventType,
        );
        if (row) rows.push(row);
      });
      continue;
    }

    const affectedAddress = payload.address;
    const amount = payload.amount;

    const row = buildEvmBlacklistRow(
      config,
      log,
      affectedAddress,
      amount,
      blockNumber,
      timestamp,
      "",
      payload.eventType,
    );
    if (row) rows.push(row);
    } catch (error) {
      if (!(error instanceof BlacklistDecodeError)) throw error;
      failures.push({ log, reason: error.reason });
      const block = Number(log.blockNumber);
      const ceiling = Number.isSafeInteger(block) ? block - 1 : -1;
      coverageCeiling = coverageCeiling == null ? ceiling : Math.min(coverageCeiling, ceiling);
    }
  }
  if (droppedForTimestamp > 0) {
    logWorkerEventArgs("handler", "warn",
      `[blacklist] parseEvmLogs for ${config.configKey}: dropped ${droppedForTimestamp} log(s) due to missing block/timestamp`,
    );
  }
  return { rows, coverageCeiling, failures };
}

async function parseEvmLogsWithRetry(
  db: D1Database,
  config: ContractEventConfig,
  logs: EvmLogLike[],
  observation: number,
  blockTimestamps?: Map<number, number>,
): Promise<ParsedEvmLogs> {
  const parsed = decodeEvmLogs(config, logs, blockTimestamps);
  if (parsed.failures.length === 0) return parsed;
  const quarantined = new Set<EvmLogLike>();
  for (const failure of parsed.failures) {
    const log = failure.log;
    if (await quarantineBlacklistDecodeFailure(db, config.configKey,
      `${log.blockNumber}:${log.transactionHash}:${log.logIndex}`, failure.reason, log, observation)) {
      quarantined.add(log);
    }
  }
  return quarantined.size === 0 ? parsed
    : decodeEvmLogs(config, logs.filter((log) => !quarantined.has(log)), blockTimestamps);
}

async function resolveRpcLogTarget(
  chainId: string,
  runBudget: Pick<BlacklistRunBudget, "subrequestBudget" | "deadlineMs">,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  excludedUrls: ReadonlySet<string> = new Set(),
): Promise<RpcLogTarget | null> {
  for (const target of getRpcLogCandidates(chainId, chainRpcs)) {
    throwIfAborted(signal);
    if (excludedUrls.has(target.url)) continue;
    const chainHead = await getAlchemyBlockNumber(target.url, runBudget.subrequestBudget, signal, runBudget.deadlineMs);
    if (chainHead != null) {
      const chainWindow = RPC_LOG_SCAN_WINDOWS[chainId];
      const defaultWindow = shouldPreferRpcLogScan(chainId) ? DEFAULT_RPC_LOG_SCAN_WINDOW[target.windowClass] : Infinity;
      const scanWindowBlocks = target.endpoint.operator === "dwellir"
        ? Math.min(chainWindow?.alchemy ?? DEFAULT_RPC_LOG_SCAN_WINDOW.alchemy, target.endpoint.maxLogBlockSpan ?? Infinity)
        : chainWindow != null
          ? chainWindow[target.windowClass]
          : Math.min(defaultWindow, target.endpoint.maxLogBlockSpan ?? Infinity);
      return {
        rpcUrl: target.url,
        endpoint: target.endpoint,
        chainHead,
        scanWindowBlocks: Number.isFinite(scanWindowBlocks) ? scanWindowBlocks : null,
      };
    }
  }

  return null;
}

function mergeBootstrapWindow(
  prev: FetchEvmEventsIncrementalResult,
  next: FetchEvmEventsIncrementalResult,
): FetchEvmEventsIncrementalResult {
  const merged: FetchEvmEventsIncrementalResult = {
    ...next,
    rows: [...prev.rows, ...next.rows],
    maxBlock: Math.max(prev.maxBlock, next.maxBlock),
    usedRpcLogs: prev.usedRpcLogs || next.usedRpcLogs,
    providerCalls: prev.providerCalls + next.providerCalls,
    maxSplitDepth: Math.max(prev.maxSplitDepth, next.maxSplitDepth),
    failureSamples: [...prev.failureSamples, ...next.failureSamples].slice(0, 4),
  };
  if (next.coveredTopicCount === next.topicCount) {
    // Match single-range semantics: a successful scan that returned rows is complete, not quiet.
    return next.coverageOutcome === "quiet" && merged.rows.length > 0
      ? { ...merged, coverageOutcome: "complete" } : merged;
  }
  // Every topic still covers the completed windows; keep that frontier as the cursor. A runtime or
  // subrequest budget stop mid-topics stays "incomplete"; only a provider gap is "partial".
  return { ...merged, rows: prev.rows, maxBlock: prev.maxBlock, coveredTopicCount: next.topicCount,
    scannedToBlock: prev.scannedToBlock, coverageOutcome: next.incomplete && !next.apiError ? "incomplete" : "partial" };
}

/**
 * Scan from `fromBlock` to the safe head. Configs with bootstrap windows scan
 * one window at a time; the returned frontier is the last contiguous block
 * proven for every topic. The caller persists it only at config finalization:
 * a hard crash before finalization replays from the prior durable cursor, while
 * a handled provider gap or budget stop (`minimumConfigWindowMs` reserve or
 * subrequest budget, checked between windows) checkpoints that frontier, so the
 * next run resumes there instead of rescanning the dense range.
 */
export async function fetchEvmEventsIncremental(
  db: D1Database,
  config: ContractEventConfig,
  apiKey: string | null,
  fromBlock: number,
  timestampCache: Map<string, number>,
  runBudget: BlacklistRunBudget,
  rateLimit: RateLimitedFetch,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  knownChainHead?: number | null,
): Promise<FetchEvmEventsIncrementalResult> {
  const ceilings: (number | null)[] = [
    ...(config.bootstrapWindows ?? []).map(([, to]) => to).filter((to) => to >= fromBlock),
    null,
  ];
  const admission = createLogAdmission(config);
  let cursor = fromBlock;
  let chainHead = knownChainHead ?? null;
  let merged: FetchEvmEventsIncrementalResult | null = null;
  for (const ceiling of ceilings) {
    if (merged && (blacklistShouldStopBeforeNextConfig(runBudget) || blacklistSubrequestBudgetReached(runBudget))) {
      return { ...merged, incomplete: true, coverageOutcome: "incomplete" };
    }
    const result = await scanEvmEventRange(db, config, apiKey, cursor, timestampCache, runBudget, rateLimit,
      signal, chainRpcs, chainHead, ceiling, admission, merged == null);
    // Conflicts may implicate a previous bootstrap window. Do not commit either copy.
    if (result.coverageOutcome === "incomplete" && result.scannedToBlock == null) {
      return { ...result, maxBlock: fromBlock - 1, scannedToBlock: fromBlock - 1,
        maxSplitDepth: Math.max(merged?.maxSplitDepth ?? 0, result.maxSplitDepth),
        providerCalls: (merged?.providerCalls ?? 0) + result.providerCalls };
    }
    merged = merged ? mergeBootstrapWindow(merged, result) : result;
    chainHead = result.chainHead ?? chainHead;
    if (ceiling == null || result.apiError || result.incomplete || result.scannedToBlock !== ceiling) return merged;
    cursor = ceiling + 1;
  }
  return merged!;
}

async function scanEvmEventRange(
  db: D1Database,
  config: ContractEventConfig,
  apiKey: string | null,
  fromBlock: number,
  timestampCache: Map<string, number>,
  runBudget: BlacklistRunBudget,
  rateLimit: RateLimitedFetch,
  signal: AbortSignal | undefined,
  chainRpcs: Map<string, ChainRpcConfig> | undefined,
  knownChainHead: number | null | undefined,
  ceilingBlock: number | null,
  { admit, observe }: ReturnType<typeof createLogAdmission>,
  rereadIndex: boolean,
): Promise<FetchEvmEventsIncrementalResult> {
  const evmChainId = config.chain.evmChainId;
  if (evmChainId == null) {
    return {
      rows: [],
      maxBlock: fromBlock - 1,
      apiError: false,
      chainHead: null,
      usedRpcLogs: false,
      scannedToBlock: null,
      safeHead: null,
      incomplete: false,
      coverageOutcome: "quiet",
      topicCount: 0,
      coveredTopicCount: 0,
      providerCalls: 0,
      maxSplitDepth: 0,
      failureSamples: [],
    };
  }

  // Rows found below `fromBlock` are returned; coverage and the cursor still start at `fromBlock`.
  const explorerFromBlock = rereadIndex
    ? Math.min(fromBlock, Math.max(config.startBlock ?? 0, fromBlock - nominalBlocks(evmChainId, BLACKLIST_INDEX_REREAD_SEC)))
    : fromBlock;
  const allRows: BlacklistRow[] = [];
  let apiError = false;
  let chainHead: number | null = knownChainHead ?? null;
  let safeHead: number | null = chainHead == null ? null : getEvmSafeHead(evmChainId, chainHead);
  let usedRpcLogs = false;
  let minCoveredScannedToBlock: number | null = null;
  let incomplete = false;
  let coveredTopicCount = 0;
  let providerCalls = 0;
  let maxSplitDepth = 0;
  const failureSamples: string[] = [];
  let explorerUnavailable = false;
  let rpcTargetPromise: Promise<RpcLogTarget | null> | null = null;
  const getRpcTarget = (): Promise<RpcLogTarget | null> => {
    rpcTargetPromise ??= resolveRpcLogTarget(config.chain.chainId, runBudget, signal, chainRpcs);
    return rpcTargetPromise;
  };
  const fetchRpcWindow = async (
    target: RpcLogTarget,
    queries: readonly BlacklistTopicQuery[],
  ): Promise<{
    safeHead: number;
    scanToBlock: number;
    logs: AlchemyLogsFetchResult | null;
  } | null> => {
    const topicFilters: AlchemyTopicFilter[] = [
      { index: 0, value: queries.length === 1 ? queries[0]!.topicHash : queries.map((query) => query.topicHash) },
    ];
    const sharedIndexedTopic = queries[0]?.indexedTopic;
    if (sharedIndexedTopic) {
      topicFilters.push({ index: sharedIndexedTopic.index, value: sharedIndexedTopic.value });
    }
    // Every topic must prove coverage against the same observed head. A newer
    // fallback head must not move the goalpost after earlier explorer topics.
    const observedSafeHead = getEvmSafeHead(evmChainId, target.chainHead);
    const targetSafeHead = safeHead ?? observedSafeHead;
    // A lagging fallback still cannot prove the original target was covered.
    const availableSafeHead = Math.min(targetSafeHead, observedSafeHead, ceilingBlock ?? Infinity);
    const scanToBlock = target.scanWindowBlocks != null
      ? Math.min(availableSafeHead, fromBlock + target.scanWindowBlocks - 1)
      : availableSafeHead;
    const batches: AlchemyLogsFetchResult[] = [];
    // Separate the per-request provider range from this config's catch-up range.
    // Incumbent pacing stays unchanged, including Avalanche's eight serial pages.
    const catchUpCalls = target.endpoint.operator === "dwellir" ? DWELLIR_CATCH_UP_MAX_CALLS : null;
    let finalBlock = catchUpCalls != null && target.scanWindowBlocks != null
      ? Math.min(availableSafeHead, fromBlock + target.scanWindowBlocks * catchUpCalls - 1)
      : config.chain.chainId === "avalanche" && target.scanWindowBlocks === 2_000
        ? Math.min(availableSafeHead, fromBlock + 16_000 - 1) : scanToBlock;
    let calls = 0;
    let start = fromBlock;
    do {
      const end = Math.min(finalBlock, start + (target.scanWindowBlocks ?? finalBlock - start + 1) - 1);
      const batch = start > end
        ? { logs: [], complete: true, scannedToBlock: end, calls: 0, maxDepth: 0 }
        : await fetchAlchemyLogs(target.rpcUrl, config.contractAddress,
          topicFilters, start, end,
          runBudget.subrequestBudget, signal, { deadlineMs: runBudget.deadlineMs,
            endpoint: target.endpoint, headBlock: target.chainHead,
            maxSplitCalls: catchUpCalls == null ? undefined : catchUpCalls - calls });
      if (!batch) {
        if (batches.length === 0) return { safeHead: targetSafeHead, scanToBlock: finalBlock, logs: null };
        batches.push({ logs: [], complete: false, scannedToBlock: start - 1, calls: 0, maxDepth: 0 });
        break;
      }
      const accepted = admit(batch.logs, { from: start, to: Math.min(end, batch.scannedToBlock), queries, rpc: true });
      if (accepted.invalid) {
        providerCalls += calls + batch.calls;
        maxSplitDepth = Math.max(maxSplitDepth, batch.maxDepth, ...batches.map((page) => page.maxDepth));
        return null;
      }
      batches.push({ ...batch, logs: accepted.logs });
      calls += batch.calls;
      if (!batch.complete || blacklistRuntimeBudgetReached(runBudget) || blacklistSubrequestBudgetReached(runBudget)
        || (catchUpCalls != null && calls >= catchUpCalls)) break;
      // A reserve stop is a planned, shorter catch-up target, not a provider gap.
      if (catchUpCalls != null && calls >= DWELLIR_CATCH_UP_BASE_CALLS && dwellirCatchUpReserveReached(runBudget)) {
        finalBlock = end;
        break;
      }
      start = end + 1;
    } while (start <= finalBlock);
    const last = batches[batches.length - 1]!;
    return {
      safeHead: targetSafeHead, scanToBlock: finalBlock,
      logs: { logs: batches.flatMap((batch) => batch.logs),
        complete: last.complete && last.scannedToBlock >= finalBlock,
        scannedToBlock: last.scannedToBlock, calls: batches.reduce((n, batch) => n + batch.calls, 0),
        maxDepth: Math.max(...batches.map((batch) => batch.maxDepth)),
        failureReason: last.failureReason },
    };
  };


  const topicQueries = getBlacklistTopicQueries(config);
  const preferRpcLogs = shouldPreferRpcLogScan(config.chain.chainId);
  const canBatchRpcQueries = preferRpcLogs && topicQueries.every(
    (query) => query.indexedTopic?.index === topicQueries[0]?.indexedTopic?.index
      && query.indexedTopic?.value === topicQueries[0]?.indexedTopic?.value,
  );
  throwIfAborted(signal);
  const failedRange = (reason: "cursor_ahead" | "invalid-log-identity"): FetchEvmEventsIncrementalResult => ({
    rows: [], maxBlock: fromBlock - 1, apiError: true, chainHead, usedRpcLogs, scannedToBlock: null,
    safeHead, incomplete: true, coverageOutcome: reason === "cursor_ahead" ? reason : "incomplete",
    topicCount: topicQueries.length, coveredTopicCount: 0, providerCalls, maxSplitDepth, failureSamples: [reason],
  });
  if (safeHead != null && fromBlock > safeHead + 1) return failedRange("cursor_ahead");
  for (let topicIndex = 0; topicIndex < topicQueries.length; topicIndex++) {
    const query = topicQueries[topicIndex]!;
    if (canBatchRpcQueries && topicIndex > 0) break;
    throwIfAborted(signal);
    if (blacklistRuntimeBudgetReached(runBudget)) {
      incomplete = true;
      break;
    }
    if (blacklistSubrequestBudgetReached(runBudget)) {
      incomplete = true;
      break;
    }

    let rows: BlacklistRow[] = [];
    let fetched = false;
    let sourceHadGap = false;
    let topicScannedToBlock: number | null = null;
    let noRangeRequired = false;
    const rpcQueries = canBatchRpcQueries && topicIndex === 0 ? topicQueries : [query];

    if (!preferRpcLogs && !explorerUnavailable && safeHead != null) {
      const explorerWindow = EXPLORER_LOG_SCAN_WINDOWS[config.chain.chainId];
      const scanToBlock = Math.min(safeHead, ceilingBlock ?? Infinity,
        explorerWindow == null ? Infinity : fromBlock + explorerWindow - 1);
      if (fromBlock > scanToBlock) {
        fetched = true;
        noRangeRequired = true;
        topicScannedToBlock = fromBlock - 1;
      } else {
        const fetchFrom = (startBlock: number, depth: number) => fetchEvmLogsForTopicWithCompleteness(
          evmChainId, config.contractAddress, query.topicHash, apiKey, startBlock, scanToBlock,
          depth, rateLimit, runBudget.subrequestBudget, signal, undefined, query.indexedTopic, runBudget.deadlineMs,
        );
        // The widened request never splits: past the result cap only the blocks ahead of the cursor are read.
        const widened = explorerFromBlock < fromBlock;
        let fetchedLogs = await fetchFrom(explorerFromBlock, widened ? MAX_RECURSION_DEPTH : 0);
        providerCalls += fetchedLogs.calls;
        if (widened && fetchedLogs.failureReason === "max-recursion-depth") {
          fetchedLogs = await fetchFrom(fromBlock, 0);
          providerCalls += fetchedLogs.calls;
        } else if (widened) {
          fetchedLogs = { ...fetchedLogs, maxDepth: 0 };
        }
        maxSplitDepth = Math.max(maxSplitDepth, fetchedLogs.maxDepth);
        if (fetchedLogs.failureReason && failureSamples.length < 4) {
          failureSamples.push(fetchedLogs.failureReason.slice(0, 120));
        }
        let providerScannedToBlock = Math.min(fetchedLogs.scannedToBlock, scanToBlock);
        let malformedHeld = false;
        const rejectedLogs: Record<string, unknown>[] = (fetchedLogs.rejectedLogs ?? []).map((log) =>
          log != null && typeof log === "object" ? log as Record<string, unknown> : {});
        // Check the entire page before writing retries, including a first-block
        // rejection where the explorer has no contiguous prefix to decode.
        if (rejectedLogs.length && (!rejectedLogs.every((log) => observe(log, true))
          || !fetchedLogs.logs.every((log) => observe(log, false)))) {
          return failedRange("invalid-log-identity");
        }
        for (const [index, raw] of rejectedLogs.entries()) {
          const retained = await quarantineBlacklistDecodeFailure(db, config.configKey,
            `${String(raw.blockNumber)}:${String(raw.transactionHash)}:${String(raw.logIndex)}:${index}`,
            "invalid-log-identity", raw, runBudget.deadlineMs);
          malformedHeld ||= !retained;
          if (!retained && failureSamples.length < 4) failureSamples.push("invalid-log-identity");
        }
        const intakeComplete = fetchedLogs.complete || (fetchedLogs.validatedToBlock != null && !malformedHeld);
        if (intakeComplete && fetchedLogs.validatedToBlock != null) providerScannedToBlock = Math.min(fetchedLogs.validatedToBlock, scanToBlock);
        if (providerScannedToBlock >= fromBlock) {
          const accepted = admit(fetchedLogs.logs, { from: explorerFromBlock, to: scanToBlock, queries: [query], rpc: false });
          if (accepted.invalid) return failedRange("invalid-log-identity");
          const contiguousLogs = accepted.logs.filter((log) => Number(log.blockNumber) <= providerScannedToBlock);
          const ahead = contiguousLogs.filter((log) => Number(log.blockNumber) >= fromBlock);
          const parsed = await parseEvmLogsWithRetry(db, config, ahead, runBudget.deadlineMs);
          // An unusable log behind the cursor cannot hold the blocks ahead of it.
          const late = ahead.length === contiguousLogs.length ? null : await parseEvmLogsWithRetry(db, config,
            contiguousLogs.filter((log) => Number(log.blockNumber) < fromBlock), runBudget.deadlineMs);
          failureSamples.push(...parsed.failures.slice(0, 4 - failureSamples.length).map((failure) => failure.reason));
          if (parsed.coverageCeiling != null && parsed.failures.length === 0 && failureSamples.length < 4) {
            failureSamples.push("missing-block-timestamp");
          }
          rows = [...(late?.rows ?? []), ...parsed.rows];
          fetched = true;
          topicScannedToBlock =
            parsed.coverageCeiling == null
              ? providerScannedToBlock
              : Math.min(providerScannedToBlock, Math.max(fromBlock - 1, parsed.coverageCeiling));
          sourceHadGap = !intakeComplete || parsed.coverageCeiling != null;
        } else if (!fetchedLogs.complete) {
          sourceHadGap = true;
          explorerUnavailable = true;
        }
      }
    }

    if (!fetched) {
      let rpcTarget = await getRpcTarget();
      if (rpcTarget) {
        chainHead = rpcTarget.chainHead;
        usedRpcLogs = true;
        const observedSafeHead = getEvmSafeHead(evmChainId, chainHead);
        if (fromBlock > observedSafeHead + 1) {
          safeHead = observedSafeHead;
          return failedRange("cursor_ahead");
        }
        safeHead ??= observedSafeHead;
        const rpcWindow = await fetchRpcWindow(rpcTarget, rpcQueries);
        if (!rpcWindow) return failedRange("invalid-log-identity");
        safeHead = rpcWindow.safeHead;
        let scanToBlock = rpcWindow.scanToBlock;
        let fetchedLogs = rpcWindow.logs;

        if (
          fetchedLogs
          && !fetchedLogs.complete
          && fetchedLogs.scannedToBlock < fromBlock
          && fromBlock <= scanToBlock
        ) {
          const primaryFailureReason = fetchedLogs.failureReason ?? "no-coverage";
          const fallbackTarget = await resolveRpcLogTarget(
            config.chain.chainId,
            runBudget,
            signal,
            chainRpcs,
            new Set([rpcTarget.rpcUrl]),
          );
          if (fallbackTarget) {
            if (failureSamples.length < 4) {
              failureSamples.push(`primary-failover:${primaryFailureReason}`.slice(0, 120));
            }
            const fallbackWindow = await fetchRpcWindow(fallbackTarget, rpcQueries);
            if (!fallbackWindow) {
              providerCalls += fetchedLogs.calls;
              maxSplitDepth = Math.max(maxSplitDepth, fetchedLogs.maxDepth);
              return failedRange("invalid-log-identity");
            }
            const fallbackLogs = fallbackWindow.logs;
            if (fallbackLogs && fallbackLogs.scannedToBlock > fetchedLogs.scannedToBlock) {
              providerCalls += fetchedLogs.calls;
              maxSplitDepth = Math.max(maxSplitDepth, fetchedLogs.maxDepth);
              rpcTarget = fallbackTarget;
              chainHead = fallbackTarget.chainHead;
              safeHead = fallbackWindow.safeHead;
              scanToBlock = fallbackWindow.scanToBlock;
              fetchedLogs = fallbackLogs;
            } else if (fallbackLogs) {
              providerCalls += fallbackLogs.calls;
              maxSplitDepth = Math.max(maxSplitDepth, fallbackLogs.maxDepth);
              if (fallbackLogs.failureReason && failureSamples.length < 4) {
                failureSamples.push(`fallback:${fallbackLogs.failureReason}`.slice(0, 120));
              }
            }
          }
        }

        if (fetchedLogs) {
          providerCalls += fetchedLogs.calls;
          maxSplitDepth = Math.max(maxSplitDepth, fetchedLogs.maxDepth);
          if (fetchedLogs.failureReason && failureSamples.length < 4) {
            failureSamples.push(fetchedLogs.failureReason.slice(0, 120));
          }
          noRangeRequired = fromBlock > scanToBlock;
          const uniqueBlocks = [...new Set(fetchedLogs.logs.map((log) => Number(log.blockNumber)))];
          const blockTimestamps =
            uniqueBlocks.length > 0
              ? await resolveBlockTimestamps(rpcTarget.rpcUrl, uniqueBlocks, runBudget.subrequestBudget, {
                  signal,
                  localCache: timestampCache,
                  blockHashes: blockHashesForLogs(fetchedLogs.logs),
                  persistentCache: {
                    db,
                    chainId: config.chain.chainId,
                  },
                })
              : new Map<number, number>();
          let eventScannedToBlock = Math.min(fetchedLogs.scannedToBlock, scanToBlock);
          if (uniqueBlocks.length > blockTimestamps.size) {
            if (failureSamples.length < 4) failureSamples.push("missing-block-timestamp");
            const earliestMissingBlock = uniqueBlocks
              .filter((block) => !blockTimestamps.has(block))
              .reduce((min, block) => Math.min(min, block), Number.POSITIVE_INFINITY);
            if (Number.isFinite(earliestMissingBlock)) {
              eventScannedToBlock = Math.min(eventScannedToBlock, earliestMissingBlock - 1);
            }
          }
          topicScannedToBlock = eventScannedToBlock;

          const parsed = await parseEvmLogsWithRetry(db, config, fetchedLogs.logs, runBudget.deadlineMs, blockTimestamps);
          failureSamples.push(...parsed.failures.slice(0, 4 - failureSamples.length).map((failure) => failure.reason));
          if (parsed.coverageCeiling != null) {
            eventScannedToBlock = Math.min(eventScannedToBlock, Math.max(fromBlock - 1, parsed.coverageCeiling));
            topicScannedToBlock = eventScannedToBlock;
          }
          rows = parsed.rows;
          fetched = true;
          sourceHadGap =
            !fetchedLogs.complete ||
            parsed.coverageCeiling != null ||
            (uniqueBlocks.length > 0 && blockTimestamps.size < uniqueBlocks.length);
        }
      }
    }

    if (!fetched) {
      apiError = true;
      continue;
    }

    if (sourceHadGap) {
      apiError = true;
    }
    if (topicScannedToBlock != null && (topicScannedToBlock >= fromBlock || noRangeRequired)) {
      coveredTopicCount += canBatchRpcQueries ? rpcQueries.length : 1;
      minCoveredScannedToBlock =
        minCoveredScannedToBlock == null
          ? topicScannedToBlock
          : Math.min(minCoveredScannedToBlock, topicScannedToBlock);
    }

    allRows.push(...rows);
  }

  const coveredRows =
    minCoveredScannedToBlock == null
      ? []
      : allRows.filter((row) => row.block_number <= minCoveredScannedToBlock);
  const coveredMaxBlock = coveredRows.reduce((max, row) => Math.max(max, row.block_number), fromBlock - 1);
  const targetHead = safeHead == null ? null : Math.min(safeHead, ceilingBlock ?? Infinity);
  if (!incomplete && !apiError && coveredTopicCount === topicQueries.length
    && (targetHead == null || minCoveredScannedToBlock == null || minCoveredScannedToBlock < targetHead)) {
    incomplete = true;
    failureSamples.push("behind-safe-head");
  }
  const coverageOutcome: BlacklistScanCoverageOutcome = incomplete
    ? "incomplete"
    : coveredTopicCount < topicQueries.length
      ? coveredTopicCount > 0
        ? "missing_topic"
        : "provider_error"
      : apiError
        ? minCoveredScannedToBlock != null && minCoveredScannedToBlock >= fromBlock
          ? "partial"
          : "provider_error"
        : coveredRows.length === 0
          ? "quiet"
          : "complete";

  return {
    rows: coveredRows,
    maxBlock: coveredMaxBlock,
    apiError,
    chainHead,
    usedRpcLogs,
    scannedToBlock: coveredTopicCount < topicQueries.length ? fromBlock - 1 : minCoveredScannedToBlock,
    safeHead,
    incomplete,
    coverageOutcome,
    topicCount: topicQueries.length,
    coveredTopicCount,
    providerCalls,
    maxSplitDepth,
    failureSamples,
  };
}
