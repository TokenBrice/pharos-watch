import { z } from "zod";
import { ETHERSCAN_V2_BASE } from "./constants";
import { decimalNumberFromBigInt, parseQuantityHex } from "./bigint";
import { fetchJsonWithRetry } from "./fetch-retry";
import { logWorkerEvent } from "./structured-log";
import { FetchRequestNotStartedError, throwIfAborted } from "./abort";

const MAX_RECURSION_DEPTH = 8;
const ETHERSCAN_MAX_RESULTS = 1000;

/** Etherscan v2 proxy replies are raw JSON-RPC envelopes; only the hex quantity is read here. */
const EtherscanBlockNumberSchema = z.object({ result: z.string().optional() });

/** `result` is an array of logs or an error string; the caller proves which before trusting it. */
const EtherscanLogsResponseSchema = z.object({
  status: z.string().optional(),
  message: z.string().optional(),
  result: z.unknown().optional(),
});


export interface SubrequestBudget {
  count: number;
  limit: number;
}

export function createBudget(limit = 900): SubrequestBudget {
  return { count: 0, limit };
}

export function admitSubrequest(budget: SubrequestBudget): boolean {
  if (budgetExhausted(budget)) return false;
  budget.count++;
  return true;
}

export function budgetExhausted(budget: SubrequestBudget): boolean {
  return budget.count >= budget.limit;
}


// The configured throughput travels with the limiter so callers that report it
// (cron run metadata) read the rate actually in force rather than restating a
// default an injected limiter may have replaced. Hand-rolled limiters may omit
// it, so treat it as unknown rather than assuming a default.
export type RateLimitedFetch = {
  <T>(fn: () => Promise<T>): Promise<T>;
  readonly requestsPerSecond?: number;
};

export function createRateLimiter(requestsPerSecond: number): RateLimitedFetch {
  let pending = Promise.resolve();
  const interval = Math.ceil(1000 / requestsPerSecond);

  const limiter = function <T>(fn: () => Promise<T>): Promise<T> {
    const execute = pending.then(async () => {
      const result = await fn();
      await new Promise((r) => setTimeout(r, interval));
      return result;
    });
    pending = execute.then(
      () => {},
      () => {},
    );
    return execute;
  };

  return Object.assign(limiter, { requestsPerSecond });
}


export function decodeAddress(topicOrData: string): string {
  const cleaned = topicOrData.startsWith("0x") ? topicOrData.slice(2) : topicOrData;
  return "0x" + cleaned.slice(24).toLowerCase();
}

export function decodeUint256(hexData: string, decimals: number): number {
  const cleaned = hexData.startsWith("0x") ? hexData.slice(2) : hexData;
  return decimalNumberFromBigInt(BigInt("0x" + cleaned), decimals);
}

export function decodeUint256Word(hexData: string | null | undefined, decimals: number): number | null {
  if (typeof hexData !== "string") return null;
  const cleaned = hexData.startsWith("0x") ? hexData.slice(2) : hexData;
  if (!/^[0-9a-fA-F]{64}$/.test(cleaned)) return null;
  return decimalNumberFromBigInt(BigInt("0x" + cleaned), decimals);
}



export function decodeUint256AtSlotOrNull(hexData: string, slotIndex: number, decimals: number): number | null {
  return decodeUint256Word(readDataWord(hexData, slotIndex), decimals);
}

/**
 * Extract a 32-byte data word (hex string with 0x prefix) at slot index from
 * ABI-encoded event data. Returns null when data is shorter than expected.
 * Compose with `decodeAddress(...)` to extract unindexed address parameters.
 */
export function readDataWord(hexData: string, slotIndex: number): string | null {
  const cleaned = hexData.startsWith("0x") ? hexData.slice(2) : hexData;
  const start = slotIndex * 64;
  if (cleaned.length < start + 64) return null;
  return "0x" + cleaned.slice(start, start + 64);
}


export async function getEvmBlockNumber(
  evmChainId: number,
  apiKey: string | null,
  rateLimit: RateLimitedFetch,
  budget: SubrequestBudget,
  signal?: AbortSignal,
  deadlineMs?: number,
): Promise<number | null> {
  if (budgetExhausted(budget)) return null;

  const params = new URLSearchParams({
    chainid: evmChainId.toString(),
    module: "proxy",
    action: "eth_blockNumber",
  });
  if (apiKey) params.set("apikey", apiKey);

  try {
    const json = await rateLimit(async () => {
      const result = await fetchJsonWithRetry<unknown>(
        `${ETHERSCAN_V2_BASE}?${params}`,
        { signal },
        0,
        { deadlineMs, beforeRequest: () => admitSubrequest(budget), returnFinalResponse: true, maxResponseBytes: 256 * 1024 },
      );
      if (!result?.response.ok) return null;
      const envelope = EtherscanBlockNumberSchema.safeParse(result.body);
      return envelope.success ? envelope.data : null;
    });
    const parsed = parseQuantityHex(json?.result);
    if (parsed == null) return null;
    const parsedNumber = Number(parsed);
    return Number.isSafeInteger(parsedNumber) ? parsedNumber : null;
  } catch {
    return null;
  }
}


export interface EtherscanLogEntry {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  timeStamp: string;
  transactionHash: string;
  logIndex: string;
}

const EVM_ADDRESS_HEX_RE = /^0x[0-9a-fA-F]{40}$/;
const EVM_TOPIC_HEX_RE = /^0x[0-9a-fA-F]{64}$/;
const EVM_HASH_HEX_RE = /^0x[0-9a-fA-F]{64}$/;
const EVM_QUANTITY_HEX_RE = /^0x[0-9a-fA-F]+$/;
/** Etherscan log data is whole ABI words, so the hex body is always even-length. */
const EVM_DATA_HEX_RE = /^0x[0-9a-fA-F]*$/;

function normalizeEtherscanLogEntry(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  const log = value as Record<string, unknown>;
  // Etherscan encodes a zero log index as an empty hex quantity.
  return log.logIndex === "0x" ? { ...log, logIndex: "0x0" } : value;
}

function isEtherscanLogEntry(value: unknown): value is EtherscanLogEntry {
  if (!value || typeof value !== "object") return false;
  const log = value as Record<string, unknown>;
  return typeof log.address === "string"
    && EVM_ADDRESS_HEX_RE.test(log.address)
    && Array.isArray(log.topics)
    && log.topics.length > 0
    && log.topics.every((topic) => typeof topic === "string" && EVM_TOPIC_HEX_RE.test(topic))
    && typeof log.data === "string"
    && EVM_DATA_HEX_RE.test(log.data)
    && log.data.length % 2 === 0
    && typeof log.blockNumber === "string"
    && EVM_QUANTITY_HEX_RE.test(log.blockNumber)
    && typeof log.timeStamp === "string"
    && EVM_QUANTITY_HEX_RE.test(log.timeStamp)
    && typeof log.transactionHash === "string"
    && EVM_HASH_HEX_RE.test(log.transactionHash)
    && typeof log.logIndex === "string"
    && EVM_QUANTITY_HEX_RE.test(log.logIndex);
}

export interface EvmLogFetchResult {
  logs: EtherscanLogEntry[];
  complete: boolean;
  scannedToBlock: number;
  calls: number;
  maxDepth: number;
  failureReason?: string;
  rejectedLogs?: unknown[];
  validatedToBlock?: number;
}

/**
 * Fetch EVM logs for a single topic0 hash from Etherscan v2.
 *
 * Returns a completeness-aware result so callers can distinguish reliable
 * empty scans from partial failures; splits the block range recursively
 * when the provider caps results.
 */
export async function fetchEvmLogsForTopicWithCompleteness(
  evmChainId: number,
  contractAddress: string,
  topicHash: string,
  apiKey: string | null,
  fromBlock: number,
  toBlock: number,
  depth: number,
  rateLimit: RateLimitedFetch,
  budget: SubrequestBudget,
  signal?: AbortSignal,
  timeoutMs = 30_000,
  indexedTopic?: { index: 1 | 2; value: string },
  deadlineMs?: number,
): Promise<EvmLogFetchResult> {
  const unscannedBlock = fromBlock - 1;
  if (budgetExhausted(budget) || (deadlineMs != null && Date.now() >= deadlineMs)) {
    return {
      logs: [],
      complete: false,
      scannedToBlock: unscannedBlock,
      calls: 0,
      maxDepth: depth,
      failureReason: budgetExhausted(budget) ? "budget-exhausted" : "runtime-budget",
    };
  }
  if (depth > MAX_RECURSION_DEPTH) {
    return {
      logs: [],
      complete: false,
      scannedToBlock: unscannedBlock,
      calls: 0,
      maxDepth: depth,
      failureReason: "max-recursion-depth",
    };
  }

  const params = new URLSearchParams({
    chainid: evmChainId.toString(),
    module: "logs",
    action: "getLogs",
    address: contractAddress,
    fromBlock: fromBlock.toString(),
    toBlock: toBlock.toString(),
    topic0: topicHash,
  });
  if (apiKey) params.set("apikey", apiKey);
  if (indexedTopic) {
    params.set(`topic${indexedTopic.index}`, indexedTopic.value);
    params.set(`topic0_${indexedTopic.index}_opr`, "and");
  }

  let calls = 0;
  let unavailableReason: string | null = null;
  const json = await rateLimit(async () => {
    throwIfAborted(signal);
    const remainingMs = deadlineMs == null ? timeoutMs : Math.min(timeoutMs, deadlineMs - Date.now());
    if (budgetExhausted(budget) || remainingMs <= 0) {
      unavailableReason = budgetExhausted(budget) ? "budget-exhausted" : "runtime-budget";
      return null;
    }
    const timeout = AbortSignal.timeout(remainingMs);
    let result: Awaited<ReturnType<typeof fetchJsonWithRetry<unknown>>>;
    try {
      result = await fetchJsonWithRetry<unknown>(
        `${ETHERSCAN_V2_BASE}?${params}`,
        {
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        },
        indexedTopic ? 0 : 1,
        { deadlineMs, beforeRequest: () => {
          if (!admitSubrequest(budget)) return false;
          calls++;
          return true;
        } },
      );
    } catch (error) {
      throwIfAborted(signal);
      if (error instanceof FetchRequestNotStartedError) {
        unavailableReason = error.reason === "deadline-exceeded" ? "runtime-budget" : "budget-exhausted";
        return null;
      }
      if (timeout.aborted) {
        unavailableReason = "etherscan-timeout";
        logWorkerEvent({ scope: "lib", level: "warn", event: "etherscan_logs_timeout", message: "Etherscan log request timed out", provider: "etherscan", metadata: { chainId: evmChainId, timeoutMs: remainingMs } });
        return null;
      }
      throw error;
    }
    if (!result?.response.ok) {
      if (result) {
        logWorkerEvent({ scope: "lib", level: "warn", event: "etherscan_logs_http_error", message: "Etherscan log request returned an HTTP error", provider: "etherscan", status: result.response.status, metadata: { chainId: evmChainId } });
      }
      return null;
    }
    const envelope = EtherscanLogsResponseSchema.safeParse(result.body);
    return envelope.success ? envelope.data : null;
  });

  if (!json || json.status !== "1" || !Array.isArray(json.result)) {
    // A "No records found" message cannot admit an error payload as a complete
    // empty scan; the status/result shape must prove the empty observation.
    if (json?.message === "No records found" && json.status === "0" &&
      Array.isArray(json.result) && json.result.length === 0) {
      return { logs: [], complete: true, scannedToBlock: toBlock, calls, maxDepth: depth };
    }
    // API error — return incomplete so callers know the scan was not reliable.
    if (json) {
      logWorkerEvent({ scope: "lib", level: "warn", event: "etherscan_logs_api_error", message: "Etherscan log request returned an API error", provider: "etherscan", metadata: { chainId: evmChainId, upstreamMessage: json.message, upstreamResult: json.result ? String(json.result).slice(0, 200) : "no result" } });
    }
    return {
      logs: [],
      complete: false,
      scannedToBlock: unscannedBlock,
      calls,
      maxDepth: depth,
      failureReason: unavailableReason ?? json?.message ?? "etherscan-api-error",
    };
  }

  const rawLogs = json.result.map(normalizeEtherscanLogEntry);
  const logs = rawLogs.filter(isEtherscanLogEntry);
  if (logs.length !== rawLogs.length) {
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "etherscan_logs_malformed_entries_dropped",
      message: "Dropped malformed Etherscan log entries",
      provider: "etherscan",
      metadata: { chainId: evmChainId, dropped: rawLogs.length - logs.length, retained: logs.length },
    });
  }

  if (rawLogs.length >= ETHERSCAN_MAX_RESULTS) {
    const mid = Math.floor((fromBlock + toBlock) / 2);
    if (fromBlock === toBlock) {
      return {
        logs,
        complete: false,
        scannedToBlock: unscannedBlock,
        calls,
        maxDepth: depth,
        failureReason: "etherscan-result-cap-unsplittable",
      };
    }

    // Sequential splits to avoid fanning out into 2^depth concurrent connections.
    // Matches the sequential pattern in alchemy-logs.ts.
    const first = await fetchEvmLogsForTopicWithCompleteness(
      evmChainId,
      contractAddress,
      topicHash,
      apiKey,
      fromBlock,
      mid,
      depth + 1,
      rateLimit,
      budget,
      signal,
      timeoutMs,
      indexedTopic,
      deadlineMs,
    );
    if (!first.complete) {
      return {
        ...first,
        calls: first.calls + calls,
        maxDepth: Math.max(depth, first.maxDepth),
      };
    }
    const second = await fetchEvmLogsForTopicWithCompleteness(
      evmChainId,
      contractAddress,
      topicHash,
      apiKey,
      mid + 1,
      toBlock,
      depth + 1,
      rateLimit,
      budget,
      signal,
      timeoutMs,
      indexedTopic,
      deadlineMs,
    );
    return {
      logs: [...first.logs, ...second.logs],
      complete: second.complete,
      scannedToBlock: second.complete ? toBlock : second.scannedToBlock,
      calls: calls + first.calls + second.calls,
      maxDepth: Math.max(depth, first.maxDepth, second.maxDepth),
      failureReason: second.failureReason,
      rejectedLogs: [...(first.rejectedLogs ?? []), ...(second.rejectedLogs ?? [])],
      validatedToBlock: second.validatedToBlock,
    };
  }

  const rejectedLogs = rawLogs.filter((log) => !isEtherscanLogEntry(log));
  let scannedToBlock = toBlock;
  for (const raw of rejectedLogs) {
    const block = raw != null && typeof raw === "object"
      ? (raw as Record<string, unknown>).blockNumber : null;
    const parsedBlock = typeof block === "string" && EVM_QUANTITY_HEX_RE.test(block) ? Number(block) : NaN;
    scannedToBlock = Math.min(scannedToBlock,
      Number.isSafeInteger(parsedBlock) && parsedBlock >= fromBlock && parsedBlock <= toBlock
        ? parsedBlock - 1 : unscannedBlock);
  }
  return {
    logs, complete: rejectedLogs.length === 0, scannedToBlock, calls, maxDepth: depth,
    ...(rejectedLogs.length > 0 ? { rejectedLogs, validatedToBlock: toBlock, failureReason: "etherscan-malformed-logs" } : {}),
  };
}
