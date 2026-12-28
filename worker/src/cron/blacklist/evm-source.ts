import { BlacklistDecodeError, quarantineBlacklistDecodeFailure } from "../../lib/blacklist/decode-quarantine";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { decodeBlacklistEvmPayload } from "../../lib/blacklist/evm-payload";
import {
  DEFAULT_LOG_SPLIT_MAX_CALLS,
  blockHashesForLogs,
  fetchAlchemyLogs,
  getAlchemyBlockNumber,
  resolveBlockTimestamps,
  type AlchemyLogsFetchResult,
  type AlchemyTopicFilter,
} from "../../lib/alchemy-logs";
import { rethrowIfAborted, throwIfAborted } from "../../lib/abort";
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
  requiresExplorerLogs,
  buildBlacklistRow,
  shouldPreferRpcLogScan,
  type BlacklistRow,
  type BlacklistScanCoverageOutcome,
} from "../../lib/blacklist/shared";
export { shouldPreferRpcLogScan };
import {
  RPC_CATCH_UP_BASE_CALLS,
  blacklistBudgetStop,
  blacklistCatchUpReserveReached,
  blacklistRuntimeBudgetReached,
  blacklistShouldStopBeforeNextConfig,
  type BlacklistBudgetStop,
  type BlacklistRunBudget,
} from "../../lib/blacklist/run-budget";

const INDEXING_SAFETY_SEC = 15 * 60;
/** Unreviewed chains keep the historical 2 s assumption for the safe-head margin. */
const UNKNOWN_CHAIN_BLOCK_INTERVAL_SEC = 2;

/** Safe per-call eth_getLogs block span for EVM chains without an explicit override. */
const DEFAULT_RPC_LOG_SCAN_WINDOW = { alchemy: 10_000, fallback: 10_000 } as const;

/** Explorer scans are normally cursor-to-safe-head. Arbitrum is explicitly
 * bounded per request because its high block height makes an accidental genesis-to-head
 * query both slow and difficult to prove complete; one run walks successive windows. */
const EXPLORER_LOG_SCAN_WINDOWS: Readonly<Record<string, number>> = {
  arbitrum: 25_000_000,
};
/** Per-chain `eth_getLogs` windows. Gnosis is capped at 9_000 because dRPC's free
 *  tier rejects any range > 10_000 blocks (verified 2026-04-17). */
export const RPC_LOG_SCAN_WINDOWS: Record<string, { alchemy: number; fallback: number }> = {
  arbitrum: { alchemy: 25_000_000, fallback: 250_000 },
  base: { alchemy: 500_000, fallback: 50_000 },
  optimism: { alchemy: 500_000, fallback: 50_000 },
  // Alchemy rejects wider Avalanche ranges.
  avalanche: { alchemy: 10_000, fallback: 2_000 },
  bsc: { alchemy: 250_000, fallback: 50_000 },
  gnosis: { alchemy: 9_000, fallback: 9_000 },
  // Explorer-first chains whose RPC failover stays page-bounded.
  linea: { alchemy: 10_000, fallback: 10_000 },
  mantle: { alchemy: 10_000, fallback: 10_000 },
  plasma: { alchemy: 10_000, fallback: 10_000 },
  celo: { alchemy: 10_000, fallback: 10_000 },
};

/** Robinhood's official RPC serves its full log history at 100,000 blocks per call (40 consecutive pages, probed
 * 2026-12-28), ten times the archive's cap. It has rate-limited steady traffic, so only onboarding tries it first. */
const ROBINHOOD_ONBOARDING_LOG_RPC = { hostname: "rpc.mainnet.chain.robinhood.com", scanWindowBlocks: 100_000 } as const;
/** Retains logs for about the last 100 blocks. Every scan ends 15 minutes behind the head, so it can prove nothing. */
const ROBINHOOD_RECENT_ONLY_LOG_HOSTNAME = "robinhood-rpc.publicnode.com";

/** Avalanche incumbents page serially: one window is shorter than six hours of blocks. */
const AVALANCHE_INCUMBENT_PAGES = 8;

/** Serial catch-up calls per config on admitted Dwellir log endpoints and onboarding configs. Splits,
 *  failovers, windows and separately scanned topics all draw on this one allowance. */
const RPC_CATCH_UP_MAX_CALLS = 600;
/** Leave room for multiple header batches once a queued log walk finds events. */
const RPC_TIMESTAMP_RESERVE = 4;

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
  /** Infinity when neither the chain nor the endpoint bounds a request. */
  scanWindowBlocks: number;
};

function rpcLogScanWindow(chainId: string, endpoint: RpcEndpoint): number {
  const chainWindow = RPC_LOG_SCAN_WINDOWS[chainId];
  // Each incumbent retains its own window even after a Dwellir-first attempt.
  const windowClass: RpcLogWindowClass = endpoint.operator === "alchemy" ? "alchemy" : "fallback";
  if (endpoint.operator === "dwellir") {
    return Math.min(chainWindow?.alchemy ?? DEFAULT_RPC_LOG_SCAN_WINDOW.alchemy, endpoint.maxLogBlockSpan ?? Infinity);
  }
  if (chainWindow != null) return chainWindow[windowClass];
  return Math.min(shouldPreferRpcLogScan(chainId) ? DEFAULT_RPC_LOG_SCAN_WINDOW[windowClass] : Infinity,
    endpoint.maxLogBlockSpan ?? Infinity);
}

/**
 * Registry log-scan endpoints in failover order, including only reviewed,
 * admitted Dwellir log chains. Preserve metadata through the physical scan.
 * An onboarding config on a chain with reviewed windows tries keyed endpoints
 * before unkeyed public ones, widest window first within each; ties and
 * established configs keep the registry's Dwellir-first order. Robinhood
 * onboarding alone starts at its official RPC, then falls back to Dwellir.
 */
function getRpcLogCandidates(
  chainId: string,
  chainRpcs: Map<string, ChainRpcConfig> | undefined,
  onboarding: boolean,
): RpcLogCandidate[] {
  if (!chainRpcs) return [];
  const rpc = getChainRpc(chainRpcs, chainId);
  if (!rpc || rpc.type !== "evm") return [];
  const candidates = logScanRpcEndpoints(rpc)
    .filter((endpoint) => endpoint.url.length > 0)
    .map((endpoint) => ({ url: endpoint.url, endpoint, scanWindowBlocks: rpcLogScanWindow(chainId, endpoint) }));
  if (chainId === "robinhood") {
    const archive = candidates.filter(({ url }) => new URL(url).hostname !== ROBINHOOD_RECENT_ONLY_LOG_HOSTNAME);
    if (!onboarding) return archive;
    const isOfficial = ({ url }: RpcLogCandidate) => new URL(url).hostname === ROBINHOOD_ONBOARDING_LOG_RPC.hostname;
    return [
      ...archive.filter(isOfficial).map((candidate) => ({
        ...candidate, scanWindowBlocks: ROBINHOOD_ONBOARDING_LOG_RPC.scanWindowBlocks,
      })),
      ...archive.filter((candidate) => !isOfficial(candidate)),
    ];
  }
  return onboarding && RPC_LOG_SCAN_WINDOWS[chainId] != null
    ? candidates.sort((a, b) => Number(b.endpoint.keyed) - Number(a.endpoint.keyed)
      || b.scanWindowBlocks - a.scanWindowBlocks) : candidates;
}

type LocalReadStop = BlacklistBudgetStop | "split-call-cap";

/** The local limit that cut an explorer or RPC log read short, or null when the gap is the provider's. */
function localReadStop(read: { failureReason?: string }, runBudget: BlacklistRunBudget): LocalReadStop | null {
  const reason = read.failureReason;
  if (reason === "split-call-cap" || reason === "runtime-budget") return reason;
  if (reason === "subrequest-budget-exhausted" || reason === "budget-exhausted") return "subrequest-budget-exhausted";
  // The explorer reports a request its deadline cut short as a timeout.
  return reason === "etherscan-timeout" && blacklistRuntimeBudgetReached(runBudget) ? "runtime-budget" : null;
}

/** Stop between reads while the 60 s config window remains, so the pages already read can still be dated. The last
 * queued onboarding config's paging deadline is that same instant: a planned stop, not an exhausted run. */
function stopBeforeNextRead(runBudget: BlacklistRunBudget, onboarding: boolean): BlacklistBudgetStop | "planned" | null {
  if (!blacklistShouldStopBeforeNextConfig(runBudget)) return blacklistBudgetStop(runBudget);
  return onboarding && runBudget.catchUpDeadlineMs != null ? blacklistBudgetStop(runBudget) ?? "planned" : "runtime-budget";
}

interface EvmScanProviders {
  explorerAllowed: boolean;
  rpcHeads: Map<string, number>;
}

export interface FetchEvmEventsIncrementalResult {
  /** Only observed explorer reads count. A failure survives RPC rescue and later windows. */
  explorerOutcome?: boolean;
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
  runBudget: BlacklistRunBudget,
  blockTimestamps?: Map<number, number>,
): Promise<ParsedEvmLogs> {
  const parsed = decodeEvmLogs(config, logs, blockTimestamps);
  if (parsed.failures.length === 0) return parsed;
  const quarantined = new Set<EvmLogLike>();
  for (const failure of parsed.failures) {
    const log = failure.log;
    if (await quarantineBlacklistDecodeFailure(db, config.configKey,
      `${log.blockNumber}:${log.transactionHash}:${log.logIndex}`, failure.reason, log,
      runBudget.deadlineMs, runBudget.windowWaitLimitMs)) {
      quarantined.add(log);
    }
  }
  return quarantined.size === 0 ? parsed
    : decodeEvmLogs(config, logs.filter((log) => !quarantined.has(log)), blockTimestamps);
}

/** The first endpoint that answers with a head, the local stop that left one unasked, or null when all failed. */
async function resolveRpcLogTarget(
  chainId: string,
  runBudget: Pick<BlacklistRunBudget, "subrequestBudget" | "deadlineMs">,
  signal: AbortSignal | undefined,
  chainRpcs: Map<string, ChainRpcConfig> | undefined,
  onboarding: boolean,
  rpcHeads: Map<string, number>,
  excludedUrls: ReadonlySet<string> = new Set(),
): Promise<RpcLogTarget | BlacklistBudgetStop | null> {
  for (const target of getRpcLogCandidates(chainId, chainRpcs, onboarding)) {
    throwIfAborted(signal);
    if (excludedUrls.has(target.url)) continue;
    const stop = blacklistBudgetStop(runBudget);
    if (stop) return stop;
    const key = `${chainId}:${target.url}`;
    const chainHead = rpcHeads.get(key)
      ?? await getAlchemyBlockNumber(target.url, runBudget.subrequestBudget, signal, runBudget.deadlineMs);
    if (chainHead != null) {
      rpcHeads.set(key, chainHead);
      return {
        rpcUrl: target.url,
        endpoint: target.endpoint,
        chainHead,
        scanWindowBlocks: Number.isFinite(target.scanWindowBlocks) ? target.scanWindowBlocks : null,
      };
    }
  }

  return blacklistRuntimeBudgetReached(runBudget) ? "runtime-budget" : null;
}

function mergeBootstrapWindow(
  prev: FetchEvmEventsIncrementalResult,
  next: FetchEvmEventsIncrementalResult,
): FetchEvmEventsIncrementalResult {
  // The last sample names why the scan stopped, so it survives the cap.
  const samples = [...prev.failureSamples, ...next.failureSamples];
  const merged: FetchEvmEventsIncrementalResult = {
    ...next,
    explorerOutcome: prev.explorerOutcome === false ? false : next.explorerOutcome ?? prev.explorerOutcome,
    rows: [...prev.rows, ...next.rows],
    maxBlock: Math.max(prev.maxBlock, next.maxBlock),
    usedRpcLogs: prev.usedRpcLogs || next.usedRpcLogs,
    providerCalls: prev.providerCalls + next.providerCalls,
    maxSplitDepth: Math.max(prev.maxSplitDepth, next.maxSplitDepth),
    failureSamples: samples.length > 4 ? [...samples.slice(0, 3), ...samples.slice(-1)] : samples,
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
 * Scan from `fromBlock` to the safe head. Configs with bootstrap windows, then chains
 * with bounded explorer windows, scan one window at a time; the returned frontier is the last contiguous block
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
  onboarding = false,
  providers: EvmScanProviders = { explorerAllowed: true, rpcHeads: new Map() },
): Promise<FetchEvmEventsIncrementalResult> {
  const bootstrapCeilings = (config.bootstrapWindows ?? []).map(([, to]) => to);
  const explorerWindow = EXPLORER_LOG_SCAN_WINDOWS[config.chain.chainId];
  const admission = createLogAdmission(config);
  const catchUpSpend = { calls: 0, capped: false };
  let cursor = fromBlock;
  let chainHead = knownChainHead ?? null;
  let merged: FetchEvmEventsIncrementalResult | null = null;
  for (;;) {
    const bootstrapCeiling = bootstrapCeilings.find((to) => to >= cursor) ?? null;
    // Without a known head the RPC path owns one bounded pass, so there is no next window to plan.
    const windowEnd = explorerWindow != null && chainHead != null
      && cursor + explorerWindow - 1 < getEvmSafeHead(config.chain.evmChainId!, chainHead)
      ? cursor + explorerWindow - 1 : null;
    const ceiling = bootstrapCeiling == null || windowEnd == null
      ? bootstrapCeiling ?? windowEnd : Math.min(bootstrapCeiling, windowEnd);
    if (merged) {
      // Real exhaustion is reported ahead of the planned reserve stop, which does not mark the run's budget as hit.
      const exhausted = stopBeforeNextRead(runBudget, onboarding);
      // Extra explorer windows are catch-up: leave the queued configs their reserve, as RPC paging does.
      const reserved = explorerWindow != null && bootstrapCeiling == null && blacklistCatchUpReserveReached(runBudget);
      const allowanceSpent = shouldPreferRpcLogScan(config.chain.chainId) && catchUpSpend.capped
        && catchUpSpend.calls >= RPC_CATCH_UP_MAX_CALLS;
      if (exhausted || reserved || allowanceSpent) {
        return { ...merged, incomplete: true, coverageOutcome: "incomplete",
          failureSamples: [...merged.failureSamples.slice(0, 3), exhausted == null || exhausted === "planned" ? "behind-safe-head" : exhausted] };
      }
    }
    const result = await scanEvmEventRange(db, config, apiKey, cursor, timestampCache, runBudget, rateLimit,
      signal, chainRpcs, chainHead, ceiling, admission, merged == null, onboarding, catchUpSpend, providers);
    // Fail closed over the whole range, even when only a later window's logs disagree: one admission binds every
    // window's identities, so a conflict cannot clear the earlier windows. The next run rereads them all.
    if (result.coverageOutcome === "incomplete" && result.scannedToBlock == null) {
      return { ...result, maxBlock: fromBlock - 1, scannedToBlock: fromBlock - 1,
        explorerOutcome: merged?.explorerOutcome === false ? false : result.explorerOutcome ?? merged?.explorerOutcome,
        maxSplitDepth: Math.max(merged?.maxSplitDepth ?? 0, result.maxSplitDepth),
        providerCalls: (merged?.providerCalls ?? 0) + result.providerCalls };
    }
    merged = merged ? mergeBootstrapWindow(merged, result) : result;
    // Every window proves coverage against the first head; a lagging failover only shortens what it can read.
    chainHead ??= result.chainHead;
    if (ceiling == null || result.apiError || result.incomplete || result.scannedToBlock !== ceiling) return merged;
    cursor = ceiling + 1;
  }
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
  onboarding: boolean,
  catchUpSpend: { calls: number; capped: boolean },
  providers: EvmScanProviders,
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
  let budgetStop: BlacklistBudgetStop | null = null;
  let explorerUnavailable = !providers.explorerAllowed;
  let explorerOutcome: boolean | undefined;
  let rpcTargetPromise: ReturnType<typeof resolveRpcLogTarget> | null = null;
  const getRpcTarget = (): ReturnType<typeof resolveRpcLogTarget> => {
    rpcTargetPromise ??= resolveRpcLogTarget(config.chain.chainId, runBudget, signal, chainRpcs, onboarding, providers.rpcHeads);
    return rpcTargetPromise;
  };
  const topicQueries = getBlacklistTopicQueries(config);
  const preferRpcLogs = shouldPreferRpcLogScan(config.chain.chainId);
  // Without an explorer head every topic goes straight to RPC. Use the same OR proof as
  // RPC-first chains so onboarding need not walk identical history once per topic.
  const canBatchRpcQueries = (preferRpcLogs || (onboarding && knownChainHead == null)) && topicQueries.every(
    (query) => query.indexedTopic?.index === topicQueries[0]?.indexedTopic?.index
      && query.indexedTopic?.value === topicQueries[0]?.indexedTopic?.value,
  );
  // The cursor only reaches the slowest topic, so topics scanned one by one split what the config has left evenly.
  const groups = canBatchRpcQueries ? 1 : Math.max(1, topicQueries.length);
  const topicShare = (limit: number): number => Math.max(0, Math.floor((limit - catchUpSpend.calls) / groups));
  // Allow a head read and at least one log page before reserving more calls for dating.
  const { count, limit } = runBudget.subrequestBudget;
  const groupRequests = runBudget.catchUpDeadlineMs == null ? Infinity : Math.floor((limit - count - 1) / groups);
  const topicMaxCalls = Math.min(topicShare(RPC_CATCH_UP_MAX_CALLS), Math.max(1, groupRequests - 1));
  const topicBaseCalls = topicShare(RPC_CATCH_UP_BASE_CALLS);
  let topicCalls = 0;
  const allowanceSpent = (): boolean => catchUpSpend.capped && topicCalls >= topicMaxCalls;
  const fetchRpcWindow = async (
    target: RpcLogTarget,
    queries: readonly BlacklistTopicQuery[],
  ): Promise<{
    safeHead: number;
    scanToBlock: number;
    logs: AlchemyLogsFetchResult | null;
    /** The local limit that ended the read before it proved a block. */
    stop?: LocalReadStop;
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
    // A lagging fallback still cannot prove the original target was covered, and blocks past an
    // earlier topic's frontier cannot move the cursor this run.
    const availableSafeHead = Math.min(targetSafeHead, observedSafeHead, ceilingBlock ?? Infinity,
      minCoveredScannedToBlock ?? Infinity);
    const scanToBlock = target.scanWindowBlocks != null
      ? Math.min(availableSafeHead, fromBlock + target.scanWindowBlocks - 1)
      : availableSafeHead;
    const batches: AlchemyLogsFetchResult[] = [];
    // Separate the per-request provider range from this config's catch-up range.
    // Established incumbents keep one window per run, except Avalanche's eight serial pages.
    const catchUp = target.endpoint.operator === "dwellir" || (onboarding && target.scanWindowBlocks != null);
    // Once a config draws on the allowance, an incumbent failover spends only what is left of it.
    catchUpSpend.capped ||= catchUp;
    if (allowanceSpent() && fromBlock <= availableSafeHead) {
      return { safeHead: targetSafeHead, scanToBlock: fromBlock - 1, logs: null, stop: "split-call-cap" };
    }
    let allowance = catchUpSpend.capped ? topicMaxCalls - topicCalls : Infinity;
    let finalBlock = catchUp && target.scanWindowBlocks != null
      ? Math.min(availableSafeHead, fromBlock + target.scanWindowBlocks * allowance - 1)
      : config.chain.chainId === "avalanche" && target.scanWindowBlocks != null
        ? Math.min(availableSafeHead, fromBlock + target.scanWindowBlocks * AVALANCHE_INCUMBENT_PAGES - 1) : scanToBlock;
    let calls = 0;
    let start = fromBlock;
    do {
      const end = Math.min(finalBlock, start + (target.scanWindowBlocks ?? finalBlock - start + 1) - 1);
      const maxSplitCalls = catchUp || allowance - calls < DEFAULT_LOG_SPLIT_MAX_CALLS ? allowance - calls : undefined;
      const batch = start > end
        ? { logs: [], complete: true, scannedToBlock: end, calls: 0, maxDepth: 0 }
        : await fetchAlchemyLogs(target.rpcUrl, config.contractAddress,
          topicFilters, start, end,
          runBudget.subrequestBudget, signal, { deadlineMs: runBudget.deadlineMs,
            endpoint: target.endpoint, headBlock: target.chainHead, maxSplitCalls });
      if (!batch) {
        if (batches.length === 0) return { safeHead: targetSafeHead, scanToBlock: finalBlock, logs: null };
        batches.push({ logs: [], complete: false, scannedToBlock: start - 1, calls: 0, maxDepth: 0 });
        break;
      }
      topicCalls += batch.calls;
      catchUpSpend.calls += batch.calls;
      const accepted = admit(batch.logs, { from: start, to: Math.min(end, batch.scannedToBlock), queries, rpc: true });
      if (accepted.invalid) {
        providerCalls += calls + batch.calls;
        maxSplitDepth = Math.max(maxSplitDepth, batch.maxDepth, ...batches.map((page) => page.maxDepth));
        return null;
      }
      calls += batch.calls;
      // A local stop after a proven prefix, between pages or inside a split, is a shorter target, not a provider gap.
      const stop = batch.complete ? null : localReadStop(batch, runBudget);
      const cutShort = batch.scannedToBlock >= fromBlock ? stop : null;
      // Before any proof, only the run's budget or the config's allowance is a local stop; another endpoint may still
      // serve a range that spent one read's default split cap.
      if (stop && !cutShort && (stop !== "split-call-cap" || maxSplitCalls != null)) {
        providerCalls += calls;
        maxSplitDepth = Math.max(maxSplitDepth, batch.maxDepth);
        return { safeHead: targetSafeHead, scanToBlock: finalBlock, logs: null, stop };
      }
      batches.push({ ...batch, logs: accepted.logs, complete: batch.complete || cutShort != null });
      if (cutShort) {
        if (cutShort !== "split-call-cap") budgetStop ??= cutShort;
        finalBlock = batch.scannedToBlock;
        break;
      }
      if (!batch.complete) break;
      if (catchUpSpend.capped && runBudget.catchUpDeadlineMs != null && accepted.logs.length > 0) {
        // Bound subsequent splits as well as pages. Failover may have spent extra head reads.
        const remaining = Math.min(groupRequests - topicCalls, limit - runBudget.subrequestBudget.count);
        allowance = Math.min(allowance, calls + remaining - RPC_TIMESTAMP_RESERVE);
      }
      const exhausted = end < finalBlock ? stopBeforeNextRead(runBudget, onboarding) : null;
      if (exhausted !== "planned") budgetStop ??= exhausted;
      if (exhausted || calls >= allowance
        || (catchUp && (topicCalls >= topicBaseCalls || (onboarding && runBudget.catchUpDeadlineMs != null))
          && blacklistCatchUpReserveReached(runBudget))) {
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

  throwIfAborted(signal);
  const failedRange = (reason: "cursor_ahead" | "invalid-log-identity" | "celo-legacy-logs-require-explorer"): FetchEvmEventsIncrementalResult => ({
    rows: [], maxBlock: fromBlock - 1, apiError: true, chainHead, usedRpcLogs, explorerOutcome, scannedToBlock: null,
    safeHead, incomplete: true, coverageOutcome: reason === "cursor_ahead" ? reason : "incomplete",
    topicCount: topicQueries.length, coveredTopicCount: 0, providerCalls, maxSplitDepth, failureSamples: [reason],
  });
  if (safeHead != null && fromBlock > safeHead + 1) return failedRange("cursor_ahead");
  for (let topicIndex = 0; topicIndex < topicQueries.length; topicIndex++) {
    const query = topicQueries[topicIndex]!;
    if (canBatchRpcQueries && topicIndex > 0) break;
    throwIfAborted(signal);
    const exhausted = blacklistBudgetStop(runBudget);
    if (exhausted) {
      budgetStop ??= exhausted;
      incomplete = true;
      break;
    }
    topicCalls = 0;

    let rows: BlacklistRow[] = [];
    let fetched = false;
    let sourceHadGap = false;
    let topicScannedToBlock: number | null = null;
    let noRangeRequired = false;
    let stop: LocalReadStop | null = null;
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
        const cutShort = fetchedLogs.complete ? null : localReadStop(fetchedLogs, runBudget);
        // Tentatively fail until identity admission succeeds. Local cutoffs carry no verdict.
        const priorOutcome = explorerOutcome;
        if (!cutShort) explorerOutcome = false;
        if (!cutShort && fetchedLogs.failureReason && failureSamples.length < 4) {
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
            "invalid-log-identity", raw, runBudget.deadlineMs, runBudget.windowWaitLimitMs);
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
          const parsed = await parseEvmLogsWithRetry(db, config, ahead, runBudget);
          // An unusable log behind the cursor cannot hold the blocks ahead of it.
          const late = ahead.length === contiguousLogs.length ? null : await parseEvmLogsWithRetry(db, config,
            contiguousLogs.filter((log) => Number(log.blockNumber) < fromBlock), runBudget);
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
          // As on RPC, a local stop after a proven prefix is a shorter target, not an explorer gap.
          if (cutShort && cutShort !== "split-call-cap") budgetStop ??= cutShort;
          sourceHadGap = (!intakeComplete && !cutShort) || parsed.coverageCeiling != null;
          if (fetchedLogs.complete && !sourceHadGap && rejectedLogs.length === 0) {
            explorerOutcome = priorOutcome ?? true;
          }
        } else if (cutShort) {
          stop = cutShort;
        } else if (!fetchedLogs.complete) {
          sourceHadGap = true;
          explorerUnavailable = true;
        }
      }
    }

    if (!fetched && !stop) {
      // Before the migration, Celo RPCs can return empty log pages for blocks whose receipts contain freezes.
      if (requiresExplorerLogs(config.chain.chainId, fromBlock)) {
        return failedRange("celo-legacy-logs-require-explorer");
      }
      const resolved = allowanceSpent() ? "split-call-cap" : await getRpcTarget();
      if (typeof resolved === "string") {
        stop = resolved;
      } else if (resolved) {
        let rpcTarget = resolved;
        // Never lower a head already observed this run: a lagging endpoint would turn unread blocks into coverage.
        chainHead = Math.max(chainHead ?? 0, rpcTarget.chainHead);
        usedRpcLogs = true;
        const observedSafeHead = getEvmSafeHead(evmChainId, rpcTarget.chainHead);
        safeHead ??= observedSafeHead;
        if (fromBlock > observedSafeHead + 1) return failedRange("cursor_ahead");
        const rpcWindow = await fetchRpcWindow(rpcTarget, rpcQueries);
        if (!rpcWindow) return failedRange("invalid-log-identity");
        safeHead = rpcWindow.safeHead;
        let scanToBlock = rpcWindow.scanToBlock;
        let fetchedLogs = rpcWindow.logs;
        stop = rpcWindow.stop ?? null;

        if (
          fetchedLogs
          && !allowanceSpent()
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
            onboarding,
            providers.rpcHeads,
            new Set([rpcTarget.rpcUrl]),
          );
          if (fallbackTarget && typeof fallbackTarget !== "string") {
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
              chainHead = Math.max(chainHead, fallbackTarget.chainHead);
              safeHead = fallbackWindow.safeHead;
              scanToBlock = fallbackWindow.scanToBlock;
              fetchedLogs = fallbackLogs;
            } else if (fallbackLogs) {
              providerCalls += fallbackLogs.calls;
              maxSplitDepth = Math.max(maxSplitDepth, fallbackLogs.maxDepth);
              if (fallbackLogs.failureReason && failureSamples.length < 4) {
                failureSamples.push(`fallback:${fallbackLogs.failureReason}`.slice(0, 120));
              }
            } else if (fallbackWindow.stop && failureSamples.length < 4) {
              failureSamples.push(`fallback:${fallbackWindow.stop}`);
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
                  deadlineMs: runBudget.deadlineMs,
                  localCache: timestampCache,
                  blockHashes: blockHashesForLogs(fetchedLogs.logs),
                  persistentCache: {
                    db,
                    chainId: config.chain.chainId,
                  },
                }).catch((error: unknown) => {
                  // The resolver's cache read throws at the scan deadline; no block was dated, but the scan did not fail.
                  rethrowIfAborted(error, signal);
                  if (!blacklistRuntimeBudgetReached(runBudget)) throw error;
                  return new Map<number, number>();
                })
              : new Map<number, number>();
          let eventScannedToBlock = Math.min(fetchedLogs.scannedToBlock, scanToBlock);
          const timestampsMissing = uniqueBlocks.length > blockTimestamps.size;
          const timestampStop = timestampsMissing ? blacklistBudgetStop(runBudget) : null;
          if (timestampStop) {
            budgetStop ??= timestampStop;
            incomplete = true;
          }
          if (timestampsMissing) {
            if (!timestampStop && failureSamples.length < 4) failureSamples.push("missing-block-timestamp");
            const earliestMissingBlock = uniqueBlocks
              .filter((block) => !blockTimestamps.has(block))
              .reduce((min, block) => Math.min(min, block), Number.POSITIVE_INFINITY);
            if (Number.isFinite(earliestMissingBlock)) {
              eventScannedToBlock = Math.min(eventScannedToBlock, earliestMissingBlock - 1);
            }
          }
          topicScannedToBlock = eventScannedToBlock;

          const parsed = await parseEvmLogsWithRetry(db, config, fetchedLogs.logs, runBudget, blockTimestamps);
          failureSamples.push(...parsed.failures.slice(0, 4 - failureSamples.length).map((failure) => failure.reason));
          if (parsed.coverageCeiling != null) {
            eventScannedToBlock = Math.min(eventScannedToBlock, Math.max(fromBlock - 1, parsed.coverageCeiling));
            topicScannedToBlock = eventScannedToBlock;
          }
          rows = parsed.rows;
          fetched = true;
          sourceHadGap =
            !fetchedLogs.complete ||
            parsed.failures.length > 0 ||
            (!timestampStop && (parsed.coverageCeiling != null || timestampsMissing));
        }
      }
    }

    if (stop) {
      // Nothing past the cursor was proven, so no later topic can move it. Only an explorer failure that this stop
      // left unanswered is the provider's.
      if (stop === "split-call-cap") failureSamples.splice(2, Infinity, stop, "behind-safe-head");
      else budgetStop ??= stop;
      incomplete = true;
      apiError ||= sourceHadGap;
      break;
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
    budgetStop ??= blacklistBudgetStop(runBudget);
    if (!budgetStop) failureSamples.splice(3, Infinity, "behind-safe-head");
  }
  // Exhaustion always leaves its own reason, so it can never pass for a tolerated lag behind the safe head.
  if (incomplete && budgetStop && !failureSamples.includes(budgetStop)) failureSamples.splice(3, Infinity, budgetStop);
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
    explorerOutcome,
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
