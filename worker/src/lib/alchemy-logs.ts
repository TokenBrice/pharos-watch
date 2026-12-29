import { z } from "zod";
import { ALCHEMY_CHAINS, buildAlchemyRpcUrl, getRpcAuth, type RpcEndpoint } from "./chain-registry";
import { recordDwellirCredits } from "./rpc-provider-budget";
import { parseQuantityHex } from "./bigint";
import type { SubrequestBudget } from "./evm-logs";
import { budgetExhausted } from "./evm-logs";
import { batchExecute, buildInClause, D1_SAFE_IN_CLAUSE_BIND_LIMIT } from "./db";
import { rethrowIfAborted, throwIfAborted } from "./abort";
import { classifySplittableLogError, isRpcBatchNotExecutedError, requestJsonRpcAtUrl } from "./evm-rpc";
import { logWorkerEvent } from "./structured-log";
import type { CacheRetentionPolicy } from "./db-cache";
import { isD1ResourceWindowError, isRetriableD1OverloadError, runWithOverloadRetry } from "./d1-overload-retry";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { DAY_SECONDS } from "@shared/lib/time-constants";

const RpcErrorSchema = z.object({ code: z.number().int(), message: z.string() });

const ALCHEMY_RPC_TIMEOUT_MS = 30_000;
const TRANSACTION_CONTEXT_MAX_MEMBER_RETRIES = 8;
const ALCHEMY_RPC_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export interface AlchemyLogEntry {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string; // hex
  transactionHash: string;
  transactionIndex: string; // hex
  blockHash: string;
  logIndex: string; // hex
  removed: boolean;
}

export interface AlchemyTransactionEntry {
  hash: string;
  to: string | null;
  input: string;
  blockHash?: string | null;
  from?: string;
  blockNumber?: string;
}

export interface AlchemyTransactionReceipt {
  transactionHash: string;
  to: string | null;
  logs: AlchemyLogEntry[];
  blockHash?: string;
  blockNumber?: string;
  status?: string;
}

export interface AlchemyTransactionContextBatch {
  tx: AlchemyTransactionEntry | null;
  receipt: AlchemyTransactionReceipt | null;
  unavailableReason?: "rpc-request-not-started";
}

interface JsonRpcResponse<T> {
  jsonrpc: string;
  id: number;
  result?: T;
  error?: { code: number; message: string };
}

interface JsonRpcCallResult<T> {
  result: T | null;
  error: { code: number; message: string } | null;
  status: number;
  transientHttpError: boolean;
  unavailableReason?: "rpc-request-not-started";
}

export interface AlchemyLogsFetchResult {
  logs: AlchemyLogEntry[];
  complete: boolean;
  scannedToBlock: number;
  calls: number;
  maxDepth: number;
  failureReason?: string;
}

export interface AlchemyMultiAddressLogsFetchResult {
  /** Per-lowercase-address fetch results; incomplete addresses must fall back. */
  resultsByAddress: Map<string, AlchemyLogsFetchResult>;
  /** True only when every requested address completed through toBlock. */
  complete: boolean;
  calls: number;
  maxDepth: number;
  failureReason?: string;
}

export interface FetchAlchemyLogsOptions {
  deadlineMs?: number;
  maxSplitCalls?: number;
  endpoint?: RpcEndpoint;
  headBlock?: number;
  maxLogResults?: number;
  /** Honor endpoint.maxLogBlockSpan even for non-Dwellir endpoints (e.g. CCIP_ARCHIVE_ALCHEMY_CHAINS failover). */
  respectEndpointLogSpan?: boolean;
}

export interface AlchemyTopicFilter {
  index: number;
  value: string | readonly string[];
}

type FetchLogsRangeResult = AlchemyLogsFetchResult;

export interface PersistentBlockTimestampCache {
  db: D1Database;
  chainId: string;
  maxAgeSec?: number;
}

export interface ResolveBlockTimestampOptions {
  signal?: AbortSignal;
  localCache?: Map<string, number>;
  blockHashes?: ReadonlyMap<number, string>;
  persistentCache?: PersistentBlockTimestampCache;
  deadlineMs?: number;
}

/** A mixed fork at one height cannot establish any log's timestamp. */
export function blockHashesForLogs(logs: readonly Pick<AlchemyLogEntry, "blockNumber" | "blockHash">[]): Map<number, string> {
  const hashes = new Map<number, string>();
  for (const log of logs) {
    const block = Number(log.blockNumber);
    const hash = log.blockHash?.toLowerCase();
    if (!Number.isSafeInteger(block) || !hash) continue;
    const previous = hashes.get(block);
    hashes.set(block, previous != null && previous !== hash ? "conflicting-block-hashes" : hash);
  }
  return hashes;
}

export function buildAlchemyUrl(chainId: string, apiKey: string): string | null {
  const slug = ALCHEMY_CHAINS[chainId];
  if (!slug) return null;
  return buildAlchemyRpcUrl(slug, apiKey);
}

const HEX_QUANTITY = /^0x[0-9a-f]+$/i;

function isLogInRequestedRange(log: AlchemyLogEntry, fromBlock: number, toBlock: number): boolean {
  if (!HEX_QUANTITY.test(log.blockNumber)) return false;
  const blockNumber = Number(log.blockNumber);
  return Number.isSafeInteger(blockNumber) && blockNumber >= fromBlock && blockNumber <= toBlock;
}

function isAlchemyLogEntry(value: unknown): value is AlchemyLogEntry {
  if (!value || typeof value !== "object") return false;
  const log = value as Record<string, unknown>;
  return typeof log.address === "string"
    && Array.isArray(log.topics)
    && log.topics.every((topic) => typeof topic === "string")
    && typeof log.data === "string"
    && typeof log.blockNumber === "string"
    && typeof log.transactionHash === "string"
    && typeof log.transactionIndex === "string"
    && typeof log.blockHash === "string"
    && typeof log.logIndex === "string"
    && typeof log.removed === "boolean";
}

function isAlchemyTransactionEntry(value: unknown, txHash: string): value is AlchemyTransactionEntry {
  if (!value || typeof value !== "object") return false;
  const tx = value as Record<string, unknown>;
  return tx.hash === txHash
    && (typeof tx.to === "string" || tx.to === null)
    && typeof tx.input === "string";
}

function isAlchemyTransactionReceipt(value: unknown, txHash: string): value is AlchemyTransactionReceipt {
  if (!value || typeof value !== "object") return false;
  const receipt = value as Record<string, unknown>;
  return receipt.transactionHash === txHash
    && (typeof receipt.to === "string" || receipt.to === null)
    && Array.isArray(receipt.logs)
    && receipt.logs.every(isAlchemyLogEntry);
}

/** Diagnostic provider identity; the key never appears because auth lives outside the URL. */
function rpcProvider(url: string): { provider: "dwellir" | "alchemy" | "rpc"; name: "Dwellir" | "Alchemy" | "RPC" } {
  let host = "";
  let registered: string | undefined;
  try {
    registered = getRpcAuth(url)?.provider;
    host = new URL(url).hostname;
  } catch {
    // Unparseable URLs keep the generic label; the request itself fails closed.
  }
  if (registered === "dwellir") return { provider: "dwellir", name: "Dwellir" };
  if (registered === "alchemy" || host.endsWith(".alchemy.com")) return { provider: "alchemy", name: "Alchemy" };
  return { provider: "rpc", name: "RPC" };
}

function rpcDiagnostic(url: string, detail: string): { message: string; provider: string } {
  const { name, provider } = rpcProvider(url);
  return { message: `${name} ${detail}`, provider };
}

/** Dwellir credits are charged only once an admitted attempt actually starts. */
function meterAdmittedDwellirRequest(url: string, credits: number): () => void {
  return () => {
    if (rpcProvider(url).provider === "dwellir") recordDwellirCredits(credits);
  };
}

function claimBudgetSlot(budget: SubrequestBudget): boolean {
  if (budgetExhausted(budget)) return false;
  budget.count += 1;
  return true;
}

function computeRequestDeadlineMs(timeoutMs: number, deadlineMs?: number): number {
  const boundedTimeoutMs = Math.max(1, Math.min(ALCHEMY_RPC_TIMEOUT_MS, timeoutMs));
  const timeoutDeadlineMs = Date.now() + boundedTimeoutMs;
  return deadlineMs == null ? timeoutDeadlineMs : Math.min(deadlineMs, timeoutDeadlineMs);
}

async function jsonRpcCall<T>(
  alchemyUrl: string,
  method: string,
  params: unknown[],
  signal?: AbortSignal,
  timeoutMs = ALCHEMY_RPC_TIMEOUT_MS,
  deadlineMs?: number,
  onAttemptStart?: () => boolean | void,
  beforeRequest?: () => boolean,
): Promise<JsonRpcCallResult<T>> {
  const boundedTimeoutMs = Math.max(1, Math.min(ALCHEMY_RPC_TIMEOUT_MS, timeoutMs));
  const effectiveDeadlineMs = computeRequestDeadlineMs(boundedTimeoutMs, deadlineMs);
  const meter = meterAdmittedDwellirRequest(alchemyUrl, 1);
  const fetched = await requestJsonRpcAtUrl(alchemyUrl, { jsonrpc: "2.0", id: 1, method, params }, {
    signal, deadlineMs: effectiveDeadlineMs, responseMode: "text",
    beforeRequest,
    onAttemptStart: () => {
      if (onAttemptStart?.() === false) return false;
      meter();
    },
    timeoutMs: boundedTimeoutMs,
    maxResponseBytes: ALCHEMY_RPC_MAX_RESPONSE_BYTES,
  });
  if (fetched.status === "control-error") {
    throwIfAborted(signal);
    return { result: null, error: { code: -1, message: "rpc-request-not-started" }, status: 0,
      transientHttpError: false, unavailableReason: "rpc-request-not-started" };
  }
  if (fetched.status === "transport-error") {
    throwIfAborted(signal);
    logWorkerEvent({
      scope: "lib",
      level: "debug",
      event: "alchemy_json_rpc_fetch_failed",
      ...rpcDiagnostic(alchemyUrl, "JSON-RPC fetch failed"),
      metadata: { method },
    });
    return {
      result: null,
      error: { code: -1, message: "network failure" },
      status: 0,
      transientHttpError: true,
    };
  }
  const res = fetched.response;

  const transientHttpError = !res.ok && (res.status >= 500 || res.status === 429 || res.status === 408);

  if (fetched.status === "parse-error") {
    const err = fetched.error;
    logWorkerEvent({
      scope: "lib",
      level: "debug",
      event: "alchemy_json_rpc_response_parse_failed",
      ...rpcDiagnostic(alchemyUrl, "JSON-RPC response body parse failed"),
      status: res.status,
      metadata: { method },
      error: err,
    });
    return {
      result: null,
      error: { code: -1, message: "non-JSON response body" },
      status: res.status,
      transientHttpError: false,
    };
  }
  if (fetched.status === "invalid-envelope") {
    return { result: null, error: { code: -1, message: "invalid response identity" }, status: res.status, transientHttpError };
  }
  const json = fetched.body as JsonRpcResponse<T> | null;

  if (json?.error != null) {
    if (!RpcErrorSchema.safeParse(json.error).success) {
      return { result: null, error: { code: -1, message: "malformed RPC error" }, status: res.status, transientHttpError };
    }
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "alchemy_json_rpc_error",
      ...rpcDiagnostic(alchemyUrl, "JSON-RPC returned an error"),
      status: res.status,
      metadata: { method, rpcErrorCode: json.error.code, rpcErrorMessage: json.error.message },
    });
    return {
      result: null,
      error: json.error,
      status: res.status,
      transientHttpError,
    };
  }

  if (!res.ok) {
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "alchemy_json_rpc_http_error",
      ...rpcDiagnostic(alchemyUrl, "JSON-RPC returned an HTTP error without a JSON-RPC error"),
      status: res.status,
      metadata: { method },
    });
    return {
      result: null,
      error: { code: -1, message: `HTTP ${res.status}` },
      status: res.status,
      transientHttpError,
    };
  }

  return {
    result: json?.result ?? null,
    error: null,
    status: res.status,
    transientHttpError: false,
  };
}

export async function getAlchemyBlockNumber(
  alchemyUrl: string,
  budget: SubrequestBudget,
  signal?: AbortSignal,
  deadlineMs?: number,
): Promise<number | null> {
  const remainingMs = deadlineMs == null ? ALCHEMY_RPC_TIMEOUT_MS : deadlineMs - Date.now();
  if (budgetExhausted(budget) || remainingMs <= 0) return null;
  try {
    const rpc = await jsonRpcCall<string>(
      alchemyUrl,
      "eth_blockNumber",
      [],
      signal,
      remainingMs,
      deadlineMs,
      () => claimBudgetSlot(budget),
      () => !budgetExhausted(budget),
    );
    if (typeof rpc.result !== "string" || !/^0x[0-9a-fA-F]+$/.test(rpc.result)) return null;
    const block = Number(rpc.result);
    return Number.isSafeInteger(block) ? block : null;
  } catch (err) {
    rethrowIfAborted(err, signal);
    logWorkerEvent({
      scope: "lib",
      level: "debug",
      event: "alchemy_block_number_failed",
      ...rpcDiagnostic(alchemyUrl, "eth_blockNumber failed"),
      metadata: { method: "eth_blockNumber" },
      error: err,
    });
    return null;
  }
}

export async function getAlchemyTransactionContextBatchMany(
  alchemyUrl: string,
  txHashes: string[],
  budget: SubrequestBudget,
  signal?: AbortSignal,
  timeoutMs = ALCHEMY_RPC_TIMEOUT_MS,
  deadlineMs?: number,
): Promise<Map<string, AlchemyTransactionContextBatch>> {
  const uniqueTxHashes = [...new Set(txHashes)];
  const results = new Map<string, AlchemyTransactionContextBatch>(
    uniqueTxHashes.map((txHash) => [txHash, { tx: null, receipt: null }]),
  );
  throwIfAborted(signal);
  if (uniqueTxHashes.length === 0 || budgetExhausted(budget) || (deadlineMs != null && Date.now() >= deadlineMs)) return results;

  const payload = uniqueTxHashes.flatMap((txHash, index) => [
    {
      jsonrpc: "2.0",
      id: index * 2,
      method: "eth_getTransactionByHash",
      params: [txHash],
    },
    {
      jsonrpc: "2.0",
      id: index * 2 + 1,
      method: "eth_getTransactionReceipt",
      params: [txHash],
    },
  ]);

  const boundedTimeoutMs = Math.max(
    1,
    Math.min(ALCHEMY_RPC_TIMEOUT_MS, timeoutMs, deadlineMs != null ? deadlineMs - Date.now() : Infinity),
  );
  const effectiveDeadlineMs = computeRequestDeadlineMs(boundedTimeoutMs, deadlineMs);
  const meterBatch = meterAdmittedDwellirRequest(alchemyUrl, payload.length);
  const fetched = await requestJsonRpcAtUrl(alchemyUrl, payload, {
    signal, deadlineMs: effectiveDeadlineMs, responseMode: "text",
    beforeRequest: () => !budgetExhausted(budget),
    onAttemptStart: () => {
      if (!claimBudgetSlot(budget)) return false;
      meterBatch();
    },
    timeoutMs: boundedTimeoutMs,
    maxResponseBytes: ALCHEMY_RPC_MAX_RESPONSE_BYTES,
  });
  if (fetched.status === "control-error") {
    throwIfAborted(signal);
    for (const context of results.values()) context.unavailableReason = "rpc-request-not-started";
    return results;
  }
  if (fetched.status === "transport-error") {
    throwIfAborted(signal);
    logWorkerEvent({
      scope: "lib",
      level: "debug",
      event: "alchemy_transaction_context_batch_fetch_failed",
      ...rpcDiagnostic(alchemyUrl, "transaction-context batch fetch failed"),
    });
    return results;
  }
  const res = fetched.response;

  if (!res.ok) {
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "alchemy_transaction_context_batch_http_error",
      ...rpcDiagnostic(alchemyUrl, "transaction-context batch returned an HTTP error"),
      status: res.status,
    });
    return results;
  }

  if (fetched.status === "parse-error") {
    const err = fetched.error;
    logWorkerEvent({
      scope: "lib",
      level: "debug",
      event: "alchemy_transaction_context_batch_parse_failed",
      ...rpcDiagnostic(alchemyUrl, "transaction-context batch response body parse failed"),
      error: err,
    });
    return results;
  }
  const parsed = fetched.body;

  if (!Array.isArray(parsed)) {
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "alchemy_transaction_context_batch_non_array_response",
      ...rpcDiagnostic(alchemyUrl, "transaction-context batch returned a non-array JSON body"),
    });
    return results;
  }

  let memberRetries = 0;
  for (const item of parsed as Array<JsonRpcResponse<unknown>>) {
    if (!fetched.rows.has(item?.id)) continue;
    const error = item.error == null ? null : RpcErrorSchema.safeParse(item.error);
    if (error && !error.success) continue;
    if (error?.success && isRpcBatchNotExecutedError(error.data)
      && Number.isInteger(item.id) && item.id >= 0 && item.id < payload.length && !budgetExhausted(budget)
      && memberRetries < TRANSACTION_CONTEXT_MAX_MEMBER_RETRIES && (deadlineMs == null || Date.now() < deadlineMs)) {
      // Retry unexecuted members serially within the caller's abort, deadline,
      // and request budgets. Excess members retain their fail-closed context.
      throwIfAborted(signal);
      memberRetries++;
      const request = payload[item.id]!;
      const retryTimeoutMs = deadlineMs != null ? Math.min(timeoutMs, deadlineMs - Date.now()) : timeoutMs;
      const retried = await jsonRpcCall<unknown>(
        alchemyUrl,
        request.method,
        request.params,
        signal,
        retryTimeoutMs,
        deadlineMs,
        () => claimBudgetSlot(budget),
        () => !budgetExhausted(budget),
      );
      item.result = retried.result;
      item.error = retried.error ?? undefined;
      if (retried.unavailableReason) results.get(uniqueTxHashes[Math.floor(item.id / 2)]!)!.unavailableReason = retried.unavailableReason;
    }
    if (item?.error) {
      logWorkerEvent({
        scope: "lib",
        level: "warn",
        event: "alchemy_transaction_context_batch_item_error",
        ...rpcDiagnostic(alchemyUrl, "transaction-context batch item returned an error"),
        metadata: { rpcErrorCode: item.error.code, rpcErrorMessage: item.error.message },
      });
      continue;
    }
    const txHash = uniqueTxHashes[Math.floor(item.id / 2)];
    if (!txHash) continue;
    const current = results.get(txHash) ?? { tx: null, receipt: null };
    const validResult = item.result == null
      ? null
      : item.id % 2 === 0
      ? isAlchemyTransactionEntry(item.result, txHash)
        ? item.result
        : null
      : isAlchemyTransactionReceipt(item.result, txHash)
      ? item.result
      : null;
    if (item.result != null && validResult == null) {
      logWorkerEvent({
        scope: "lib",
        level: "warn",
        event: "alchemy_transaction_context_batch_malformed_item",
        ...rpcDiagnostic(alchemyUrl, "transaction-context batch item had a malformed result"),
        metadata: { txHash, responseId: item.id, kind: item.id % 2 === 0 ? "transaction" : "receipt" },
      });
    }
    if (item.id % 2 === 0) {
      current.tx = validResult as AlchemyTransactionEntry | null;
    } else {
      current.receipt = validResult as AlchemyTransactionReceipt | null;
    }
    results.set(txHash, current);
  }

  return results;
}

function resolveLogTransportGuards(
  fromBlock: number,
  options?: FetchAlchemyLogsOptions,
): { span?: number; maxLogResults?: number; failureReason?: string } {
  const endpoint = options?.endpoint;
  // A retained-block count floors at `head - retainedBlocks + 1`, the same
  // boundary evm-rpc.ts admits; one block earlier was silently a pruned page.
  if (endpoint?.logsHistory === "none" || (typeof endpoint?.logsHistory === "object"
    && (options?.headBlock == null || fromBlock < options.headBlock - endpoint.logsHistory.retainedBlocks + 1))) {
    return { failureReason: "log-history-unavailable" };
  }
  // Preserve incumbent lane windows; Dwellir and explicitly opted-in failover routes honor measured caps.
  const span = endpoint?.operator === "dwellir" || options?.respectEndpointLogSpan
    ? endpoint?.maxLogBlockSpan
    : undefined;
  if (span != null && (!Number.isSafeInteger(span) || span < 1)) {
    return { failureReason: "invalid-log-span" };
  }
  const maxLogResults = options?.maxLogResults ?? endpoint?.maxLogResults;
  if (maxLogResults != null && (!Number.isSafeInteger(maxLogResults) || maxLogResults < 1)) {
    return { failureReason: "invalid-log-result-cap" };
  }
  return { span, maxLogResults };
}

function buildTopicArray(topics: readonly AlchemyTopicFilter[]): (string | readonly string[] | null)[] {
  const topicArray: (string | readonly string[] | null)[] = [];
  for (const { index, value } of topics) {
    while (topicArray.length <= index) topicArray.push(null);
    topicArray[index] = value;
  }
  return topicArray;
}

export async function fetchAlchemyLogs(
  alchemyUrl: string,
  contractAddress: string,
  topics: AlchemyTopicFilter[],
  fromBlock: number,
  toBlock: number,
  budget: SubrequestBudget,
  signal?: AbortSignal,
  options?: FetchAlchemyLogsOptions,
): Promise<AlchemyLogsFetchResult | null> {
  const callBudget = {
    count: 0,
    limit: Math.max(1, Math.floor(options?.maxSplitCalls ?? DEFAULT_LOG_SPLIT_MAX_CALLS)),
  };
  const { span, maxLogResults, failureReason } = resolveLogTransportGuards(fromBlock, options);
  if (failureReason) {
    return { logs: [], complete: false, scannedToBlock: fromBlock - 1, calls: 0, maxDepth: 0, failureReason };
  }
  if (span != null && toBlock - fromBlock + 1 > span) {
    const logs: AlchemyLogEntry[] = [];
    let calls = 0;
    let maxDepth = 0;
    for (let start = fromBlock; start <= toBlock; start += span) {
      const end = Math.min(toBlock, start + span - 1);
      const page = await fetchAlchemyLogsRange(alchemyUrl, contractAddress, topics, start, end,
        budget, signal, 0, options, callBudget, maxLogResults);
      logs.push(...page.logs);
      calls += page.calls;
      maxDepth = Math.max(maxDepth, page.maxDepth);
      if (!page.complete) return { ...page, logs, calls, maxDepth };
    }
    return { logs, complete: true, scannedToBlock: toBlock, calls, maxDepth };
  }
  return fetchAlchemyLogsRange(
    alchemyUrl,
    contractAddress,
    topics,
    fromBlock,
    toBlock,
    budget,
    signal,
    0,
    options,
    callBudget,
    maxLogResults,
  );
}

const LOG_SPLIT_MAX_DEPTH = 8;
const LOG_SPLIT_MIN_RANGE = 8;
export const DEFAULT_LOG_SPLIT_MAX_CALLS = 64;

type LogSplitCallBudget = { count: number; limit: number };

async function fetchAlchemyLogsRange(
  alchemyUrl: string,
  contractAddress: string,
  topics: AlchemyTopicFilter[],
  fromBlock: number,
  toBlock: number,
  budget: SubrequestBudget,
  signal: AbortSignal | undefined,
  depth: number,
  options: { deadlineMs?: number; maxSplitCalls?: number } | undefined,
  callBudget: LogSplitCallBudget,
  maxLogResults?: number,
): Promise<FetchLogsRangeResult> {
  if (fromBlock > toBlock) {
    return { logs: [], complete: true, scannedToBlock: toBlock, calls: 0, maxDepth: depth };
  }

  const deadlineReached = (): boolean => options?.deadlineMs != null && Date.now() >= options.deadlineMs;
  if (deadlineReached()) {
    return { logs: [], complete: false, scannedToBlock: fromBlock - 1, calls: 0, maxDepth: depth,
      failureReason: "runtime-budget" };
  }

  if (budgetExhausted(budget)) {
    return {
      logs: [],
      complete: false,
      scannedToBlock: fromBlock - 1,
      calls: 0,
      maxDepth: depth,
      failureReason: "subrequest-budget-exhausted",
    };
  }
  if (callBudget.count >= callBudget.limit) {
    return {
      logs: [],
      complete: false,
      scannedToBlock: fromBlock - 1,
      calls: 0,
      maxDepth: depth,
      failureReason: "split-call-cap",
    };
  }

  const params = [
    {
      address: contractAddress,
      fromBlock: "0x" + fromBlock.toString(16),
      toBlock: "0x" + toBlock.toString(16),
      topics: buildTopicArray(topics),
    },
  ];

  try {
    const timeoutMs =
      options?.deadlineMs != null ? Math.max(1, options.deadlineMs - Date.now()) : ALCHEMY_RPC_TIMEOUT_MS;
    const rpc = await jsonRpcCall<AlchemyLogEntry[]>(
      alchemyUrl,
      "eth_getLogs",
      params,
      signal,
      timeoutMs,
      options?.deadlineMs,
      () => {
        if (budgetExhausted(budget) || callBudget.count >= callBudget.limit) return false;
        budget.count++;
        callBudget.count++;
        return true;
      },
      () => !budgetExhausted(budget) && callBudget.count < callBudget.limit,
    );
    if (rpc.unavailableReason) {
      return { logs: [], complete: false, scannedToBlock: fromBlock - 1, calls: 0, maxDepth: depth,
        failureReason: rpc.unavailableReason };
    }
    // Status 0 is a request without a usable response. Once the caller's deadline has passed, that deadline
    // aborted it; a per-request timeout before then stays the provider's failure.
    if (rpc.status === 0 && deadlineReached()) {
      return { logs: [], complete: false, scannedToBlock: fromBlock - 1, calls: 1, maxDepth: depth,
        failureReason: "runtime-budget" };
    }
    const rangeSize = toBlock - fromBlock + 1;
    let resultCapHit = false;
    if (Array.isArray(rpc.result)) {
      if (!rpc.result.every((log) => isAlchemyLogEntry(log) && log.blockHash.length > 0)) {
        return { logs: [], complete: false, scannedToBlock: fromBlock - 1, calls: 1, maxDepth: depth,
          failureReason: "invalid-log-payload" };
      }
      if (!rpc.result.every((log) => isLogInRequestedRange(log, fromBlock, toBlock))) {
        return { logs: [], complete: false, scannedToBlock: fromBlock - 1, calls: 1, maxDepth: depth,
          failureReason: "invalid-raw-log" };
      }
      if (maxLogResults == null || rpc.result.length < maxLogResults) {
        return { logs: rpc.result, complete: true, scannedToBlock: toBlock, calls: 1, maxDepth: depth };
      }
      // Result hit provider's silent truncation cap (e.g., Sonic 5,000 logs): treat as incomplete and split.
      resultCapHit = true;
    }

    const errorKind = resultCapHit
      ? "result-size"
      : classifySplittableLogError({
          message: rpc.error?.message ?? null,
          code: rpc.error?.code ?? null,
          status: rpc.status,
          transientHttpError: rpc.transientHttpError,
        });
    const minRange = resultCapHit ? 1 : LOG_SPLIT_MIN_RANGE;
    const canSplit = depth < LOG_SPLIT_MAX_DEPTH && rangeSize > minRange;

    if (!canSplit || !errorKind) {
      return {
        logs: [],
        complete: false,
        scannedToBlock: fromBlock - 1,
        calls: 1,
        maxDepth: depth,
        failureReason: resultCapHit ? "log-result-cap-exceeded" : errorKind ? "split-limit" : "provider-error",
      };
    }

    const mid = Math.floor((fromBlock + toBlock) / 2);
    if (mid < fromBlock || mid >= toBlock) {
      return {
        logs: [],
        complete: false,
        scannedToBlock: fromBlock - 1,
        calls: 1,
        maxDepth: depth,
        failureReason: resultCapHit ? "log-result-cap-exceeded" : "unsplittable-range",
      };
    }

    // Walk split ranges depth-first so one oversized scan cannot fan out into
    // many concurrent eth_getLogs requests and exhaust the shared Worker connection pool.
    const left = await fetchAlchemyLogsRange(
      alchemyUrl,
      contractAddress,
      topics,
      fromBlock,
      mid,
      budget,
      signal,
      depth + 1,
      options,
      callBudget,
      maxLogResults,
    );
    if (!left.complete) {
      return {
        logs: left.logs,
        complete: false,
        scannedToBlock: left.scannedToBlock,
        calls: 1 + left.calls,
        maxDepth: Math.max(depth, left.maxDepth),
        failureReason: left.failureReason,
      };
    }

    const right = await fetchAlchemyLogsRange(
      alchemyUrl,
      contractAddress,
      topics,
      mid + 1,
      toBlock,
      budget,
      signal,
      depth + 1,
      options,
      callBudget,
      maxLogResults,
    );

    return {
      logs: [...left.logs, ...right.logs],
      complete: right.complete,
      scannedToBlock: right.scannedToBlock,
      calls: 1 + left.calls + right.calls,
      maxDepth: Math.max(depth, left.maxDepth, right.maxDepth),
      failureReason: right.failureReason,
    };
  } catch (e) {
    rethrowIfAborted(e, signal);
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "alchemy_get_logs_failed",
      ...rpcDiagnostic(alchemyUrl, "eth_getLogs failed"),
      metadata: { method: "eth_getLogs" },
      error: e,
    });
    return {
      logs: [],
      complete: false,
      scannedToBlock: fromBlock - 1,
      calls: 1,
      maxDepth: depth,
      failureReason: "exception",
    };
  }
}

function makeFailedMultiAddressResult(
  addresses: readonly string[],
  fromBlock: number,
  calls: number,
  maxDepth: number,
  failureReason?: string,
): AlchemyMultiAddressLogsFetchResult {
  const resultsByAddress = new Map<string, AlchemyLogsFetchResult>();
  for (const address of addresses) {
    resultsByAddress.set(address, {
      logs: [],
      complete: false,
      scannedToBlock: fromBlock - 1,
      calls,
      maxDepth,
      ...(failureReason ? { failureReason } : {}),
    });
  }
  return { resultsByAddress, complete: false, calls, maxDepth, ...(failureReason ? { failureReason } : {}) };
}

/**
 * Same-chain multi-address `eth_getLogs` fetcher.
 * Splits block range FIRST on block-range errors, and splits addresses ONLY on
 * result-size / log-count / timeout errors or configured `maxLogResults` caps.
 * Never buffers across chunks; caller controls chunk size and releases arrays.
 */
export async function fetchAlchemyLogsMultiAddress(
  alchemyUrl: string,
  contractAddresses: readonly string[],
  topics: AlchemyTopicFilter[],
  fromBlock: number,
  toBlock: number,
  budget: SubrequestBudget,
  signal?: AbortSignal,
  options?: FetchAlchemyLogsOptions,
): Promise<AlchemyMultiAddressLogsFetchResult> {
  const uniqueAddresses = [...new Set(contractAddresses.map((address) => address.toLowerCase()))];
  if (uniqueAddresses.length === 0) {
    return { resultsByAddress: new Map(), complete: true, calls: 0, maxDepth: 0 };
  }
  const callBudget: LogSplitCallBudget = {
    count: 0,
    limit: Math.max(1, Math.floor(options?.maxSplitCalls ?? DEFAULT_LOG_SPLIT_MAX_CALLS)),
  };
  const { span, maxLogResults, failureReason } = resolveLogTransportGuards(fromBlock, options);
  if (failureReason) {
    return makeFailedMultiAddressResult(uniqueAddresses, fromBlock, 0, 0, failureReason);
  }
  if (span != null && toBlock - fromBlock + 1 > span) {
    let activeAddresses = [...uniqueAddresses];
    const logsByAddress = new Map<string, AlchemyLogEntry[]>(uniqueAddresses.map((addr) => [addr, []]));
    const failedByAddress = new Map<string, AlchemyLogsFetchResult>();
    let totalCalls = 0;
    let maxDepth = 0;
    let firstFailureReason: string | undefined;

    for (let start = fromBlock; start <= toBlock && activeAddresses.length > 0; start += span) {
      const end = Math.min(toBlock, start + span - 1);
      const page = await fetchAlchemyLogsMultiAddressRange(
        alchemyUrl, activeAddresses, topics, start, end, budget, signal, 0, options, callBudget, maxLogResults,
      );
      totalCalls += page.calls;
      maxDepth = Math.max(maxDepth, page.maxDepth);
      const nextActive: string[] = [];
      for (const addr of activeAddresses) {
        const entry = page.resultsByAddress.get(addr);
        if (entry?.complete) {
          logsByAddress.get(addr)!.push(...entry.logs);
          nextActive.push(addr);
        } else {
          const reason = entry?.failureReason ?? page.failureReason;
          firstFailureReason ??= reason;
          failedByAddress.set(addr, {
            logs: [...logsByAddress.get(addr)!, ...(entry?.logs ?? [])],
            complete: false,
            scannedToBlock: entry?.scannedToBlock ?? start - 1,
            calls: totalCalls,
            maxDepth,
            ...(reason ? { failureReason: reason } : {}),
          });
        }
      }
      activeAddresses = nextActive;
    }

    const resultsByAddress = new Map<string, AlchemyLogsFetchResult>();
    for (const addr of uniqueAddresses) {
      const failed = failedByAddress.get(addr);
      if (failed) {
        resultsByAddress.set(addr, failed);
      } else {
        resultsByAddress.set(addr, {
          logs: logsByAddress.get(addr)!.slice(),
          complete: true,
          scannedToBlock: toBlock,
          calls: totalCalls,
          maxDepth,
        });
      }
    }
    return {
      resultsByAddress,
      complete: failedByAddress.size === 0,
      calls: totalCalls,
      maxDepth,
      ...(firstFailureReason ? { failureReason: firstFailureReason } : {}),
    };
  }
  return fetchAlchemyLogsMultiAddressRange(
    alchemyUrl, uniqueAddresses, topics, fromBlock, toBlock, budget, signal, 0, options, callBudget, maxLogResults,
  );
}

async function fetchAlchemyLogsMultiAddressRange(
  alchemyUrl: string,
  addresses: readonly string[],
  topics: AlchemyTopicFilter[],
  fromBlock: number,
  toBlock: number,
  budget: SubrequestBudget,
  signal: AbortSignal | undefined,
  blockDepth: number,
  options: { deadlineMs?: number; maxSplitCalls?: number } | undefined,
  callBudget: LogSplitCallBudget,
  maxLogResults?: number,
): Promise<AlchemyMultiAddressLogsFetchResult> {
  if (fromBlock > toBlock) {
    const resultsByAddress = new Map<string, AlchemyLogsFetchResult>();
    for (const addr of addresses) {
      resultsByAddress.set(addr, { logs: [], complete: true, scannedToBlock: toBlock, calls: 0, maxDepth: blockDepth });
    }
    return { resultsByAddress, complete: true, calls: 0, maxDepth: blockDepth };
  }
  if (options?.deadlineMs != null && Date.now() >= options.deadlineMs) {
    return makeFailedMultiAddressResult(addresses, fromBlock, 0, blockDepth);
  }
  if (budgetExhausted(budget)) {
    return makeFailedMultiAddressResult(addresses, fromBlock, 0, blockDepth, "subrequest-budget-exhausted");
  }
  if (callBudget.count >= callBudget.limit) {
    return makeFailedMultiAddressResult(addresses, fromBlock, 0, blockDepth, "split-call-cap");
  }

  const addressSet = new Set(addresses);
  const params = [
    {
      address: addresses.length === 1 ? addresses[0] : addresses,
      fromBlock: "0x" + fromBlock.toString(16),
      toBlock: "0x" + toBlock.toString(16),
      topics: buildTopicArray(topics),
    },
  ];

  try {
    const timeoutMs =
      options?.deadlineMs != null ? Math.max(1, options.deadlineMs - Date.now()) : ALCHEMY_RPC_TIMEOUT_MS;
    const rpc = await jsonRpcCall<AlchemyLogEntry[]>(
      alchemyUrl,
      "eth_getLogs",
      params,
      signal,
      timeoutMs,
      options?.deadlineMs,
      () => {
        if (budgetExhausted(budget) || callBudget.count >= callBudget.limit) return false;
        budget.count++;
        callBudget.count++;
        return true;
      },
      () => !budgetExhausted(budget) && callBudget.count < callBudget.limit,
    );
    if (rpc.unavailableReason) {
      return makeFailedMultiAddressResult(addresses, fromBlock, 0, blockDepth, rpc.unavailableReason);
    }

    const rangeSize = toBlock - fromBlock + 1;
    let resultCapHit = false;
    if (Array.isArray(rpc.result)) {
      if (!rpc.result.every((log) => isAlchemyLogEntry(log) && log.blockHash.length > 0)) {
        return makeFailedMultiAddressResult(addresses, fromBlock, 1, blockDepth, "invalid-log-payload");
      }
      if (!rpc.result.every((log) => isLogInRequestedRange(log, fromBlock, toBlock))) {
        return makeFailedMultiAddressResult(addresses, fromBlock, 1, blockDepth, "invalid-raw-log");
      }
      if (maxLogResults == null || rpc.result.length < maxLogResults) {
        // Reject entire batch response if any log carries an unrequested emitter address.
        const buckets = new Map<string, AlchemyLogEntry[]>(addresses.map((addr) => [addr, []]));
        for (const log of rpc.result) {
          const logAddress = log.address.toLowerCase();
          if (!addressSet.has(logAddress)) {
            return makeFailedMultiAddressResult(addresses, fromBlock, 1, blockDepth, "invalid-raw-log");
          }
          buckets.get(logAddress)!.push(log);
        }
        const resultsByAddress = new Map<string, AlchemyLogsFetchResult>();
        for (const addr of addresses) {
          resultsByAddress.set(addr, {
            logs: buckets.get(addr)!.slice(),
            complete: true,
            scannedToBlock: toBlock,
            calls: 1,
            maxDepth: blockDepth,
          });
        }
        return { resultsByAddress, complete: true, calls: 1, maxDepth: blockDepth };
      }
      // Hit provider truncation cap (e.g. Sonic 5,000-log cap): treat as result-size split.
      resultCapHit = true;
    }

    const errorKind = resultCapHit
      ? "result-size"
      : classifySplittableLogError({
          message: rpc.error?.message ?? null,
          code: rpc.error?.code ?? null,
          status: rpc.status,
          transientHttpError: rpc.transientHttpError,
        });

    if (!errorKind) {
      return makeFailedMultiAddressResult(addresses, fromBlock, 1, blockDepth, "provider-error");
    }

    // Adaptive split order:
    // 1. Block-range errors -> split BLOCK RANGE FIRST (never split addresses on a block-span error).
    // 2. Result-size / log-count / timeout / maxLogResults cap -> split ADDRESSES first when > 1,
    //    then fall through to block-range splitting once down to 1 address.
    if (errorKind === "result-size" && addresses.length > 1) {
      const midAddr = Math.floor(addresses.length / 2);
      const left = await fetchAlchemyLogsMultiAddressRange(
        alchemyUrl, addresses.slice(0, midAddr), topics, fromBlock, toBlock,
        budget, signal, blockDepth, options, callBudget, maxLogResults,
      );
      const right = await fetchAlchemyLogsMultiAddressRange(
        alchemyUrl, addresses.slice(midAddr), topics, fromBlock, toBlock,
        budget, signal, blockDepth, options, callBudget, maxLogResults,
      );
      const resultsByAddress = new Map<string, AlchemyLogsFetchResult>();
      for (const [addr, res] of left.resultsByAddress) resultsByAddress.set(addr, res);
      for (const [addr, res] of right.resultsByAddress) resultsByAddress.set(addr, res);
      return {
        resultsByAddress,
        complete: left.complete && right.complete,
        calls: 1 + left.calls + right.calls,
        maxDepth: Math.max(blockDepth, left.maxDepth, right.maxDepth),
        ...(left.failureReason ?? right.failureReason ? { failureReason: left.failureReason ?? right.failureReason } : {}),
      };
    }

    const minRange = resultCapHit ? 1 : LOG_SPLIT_MIN_RANGE;
    const canSplitBlockRange = blockDepth < LOG_SPLIT_MAX_DEPTH && rangeSize > minRange;
    if (!canSplitBlockRange) {
      return makeFailedMultiAddressResult(
        addresses, fromBlock, 1, blockDepth, resultCapHit ? "log-result-cap-exceeded" : "split-limit",
      );
    }

    const mid = Math.floor((fromBlock + toBlock) / 2);
    if (mid < fromBlock || mid >= toBlock) {
      return makeFailedMultiAddressResult(
        addresses, fromBlock, 1, blockDepth, resultCapHit ? "log-result-cap-exceeded" : "unsplittable-range",
      );
    }

    const leftRange = await fetchAlchemyLogsMultiAddressRange(
      alchemyUrl, addresses, topics, fromBlock, mid,
      budget, signal, blockDepth + 1, options, callBudget, maxLogResults,
    );
    const continuing = addresses.filter((addr) => leftRange.resultsByAddress.get(addr)?.complete === true);
    if (continuing.length === 0) {
      return {
        resultsByAddress: leftRange.resultsByAddress,
        complete: false,
        calls: 1 + leftRange.calls,
        maxDepth: Math.max(blockDepth, leftRange.maxDepth),
        failureReason: leftRange.failureReason,
      };
    }

    const rightRange = await fetchAlchemyLogsMultiAddressRange(
      alchemyUrl, continuing, topics, mid + 1, toBlock,
      budget, signal, blockDepth + 1, options, callBudget, maxLogResults,
    );
    const resultsByAddress = new Map<string, AlchemyLogsFetchResult>();
    let allComplete = true;
    let firstFailure: string | undefined = leftRange.failureReason ?? rightRange.failureReason;
    for (const addr of addresses) {
      const leftRes = leftRange.resultsByAddress.get(addr);
      if (!leftRes?.complete) {
        allComplete = false;
        resultsByAddress.set(addr, leftRes ?? {
          logs: [], complete: false, scannedToBlock: fromBlock - 1,
          calls: 1 + leftRange.calls, maxDepth: Math.max(blockDepth, leftRange.maxDepth),
          ...(leftRange.failureReason ? { failureReason: leftRange.failureReason } : {}),
        });
        continue;
      }
      const rightRes = rightRange.resultsByAddress.get(addr);
      if (!rightRes?.complete) {
        allComplete = false;
        firstFailure ??= rightRes?.failureReason;
        resultsByAddress.set(addr, {
          logs: [...leftRes.logs, ...(rightRes?.logs ?? [])],
          complete: false,
          scannedToBlock: rightRes?.scannedToBlock ?? mid,
          calls: 1 + leftRange.calls + rightRange.calls,
          maxDepth: Math.max(blockDepth, leftRange.maxDepth, rightRange.maxDepth),
          ...(rightRes?.failureReason ? { failureReason: rightRes.failureReason } : {}),
        });
        continue;
      }
      resultsByAddress.set(addr, {
        logs: [...leftRes.logs, ...rightRes.logs],
        complete: true,
        scannedToBlock: toBlock,
        calls: 1 + leftRange.calls + rightRange.calls,
        maxDepth: Math.max(blockDepth, leftRange.maxDepth, rightRange.maxDepth),
      });
    }
    return {
      resultsByAddress,
      complete: allComplete,
      calls: 1 + leftRange.calls + rightRange.calls,
      maxDepth: Math.max(blockDepth, leftRange.maxDepth, rightRange.maxDepth),
      ...(firstFailure ? { failureReason: firstFailure } : {}),
    };
  } catch (e) {
    rethrowIfAborted(e, signal);
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "alchemy_get_logs_failed",
      ...rpcDiagnostic(alchemyUrl, "eth_getLogs failed"),
      metadata: { method: "eth_getLogs", addressCount: addresses.length },
      error: e,
    });
    return makeFailedMultiAddressResult(addresses, fromBlock, 1, blockDepth, "exception");
  }
}

const TIMESTAMP_BATCH_SIZE = 50;
const TIMESTAMP_CACHE_READ_FIXED_BINDINGS = 2; // chain_id + updated_at
const TIMESTAMP_CACHE_READ_CHUNK = Math.max(1, D1_SAFE_IN_CLAUSE_BIND_LIMIT - TIMESTAMP_CACHE_READ_FIXED_BINDINGS);
const DEFAULT_TIMESTAMP_CACHE_MAX_AGE_SEC = 14 * DAY_SECONDS;
const ALCHEMY_BLOCK_TIMESTAMP_CACHE_POLICY = {
  storage: "domain-table",
  schemaId: "alchemy:block-timestamp:v1",
  ttlSec: DEFAULT_TIMESTAMP_CACHE_MAX_AGE_SEC,
  stale: "reject",
  invalid: "retain",
} satisfies CacheRetentionPolicy;
const TIMESTAMP_RETRY_BATCH_SIZES = [TIMESTAMP_BATCH_SIZE, 10, 1] as const;

interface BlockTimestampBatchResult {
  timestamps: Map<number, number>;
  blockHashes: Map<number, string>;
  issueCount: number;
}

async function fetchBlockTimestampBatch(
  alchemyUrl: string,
  batch: number[],
  signal?: AbortSignal,
  timeoutMs = ALCHEMY_RPC_TIMEOUT_MS,
  onAttemptStart?: () => boolean | void,
  deadlineMs?: number,
  beforeRequest?: () => boolean,
): Promise<BlockTimestampBatchResult> {
  const missingAll = (issueCount = 1): BlockTimestampBatchResult => ({
    blockHashes: new Map<number, string>(),
    timestamps: new Map<number, number>(),
    issueCount,
  });

  const payload = batch.map((block, idx) => ({
    jsonrpc: "2.0",
    id: idx,
    method: "eth_getBlockByNumber",
    params: ["0x" + block.toString(16), false],
  }));

  try {
    const boundedTimeoutMs = Math.max(1, Math.min(ALCHEMY_RPC_TIMEOUT_MS, timeoutMs));
    const effectiveDeadlineMs = computeRequestDeadlineMs(boundedTimeoutMs, deadlineMs);
    const meter = meterAdmittedDwellirRequest(alchemyUrl, payload.length);
    const fetched = await requestJsonRpcAtUrl(alchemyUrl, payload, {
      signal, deadlineMs: effectiveDeadlineMs, responseMode: "text",
      beforeRequest,
      onAttemptStart: () => {
        if (onAttemptStart?.() === false) return false;
        meter();
      },
      timeoutMs: boundedTimeoutMs,
      maxResponseBytes: ALCHEMY_RPC_MAX_RESPONSE_BYTES,
    });
    if (fetched.status === "transport-error" || fetched.status === "control-error") {
      if (fetched.error != null) throw fetched.error;
      return missingAll();
    }
    const res = fetched.response;
    if (!res.ok) {
      logWorkerEvent({
        scope: "lib",
        level: "warn",
        event: "alchemy_block_timestamp_batch_http_error",
        ...rpcDiagnostic(alchemyUrl, "block timestamp batch returned an HTTP error"),
        status: res.status,
        metadata: { method: "eth_getBlockByNumber", batchSize: batch.length },
      });
      return missingAll();
    }

    if (fetched.status === "parse-error") throw fetched.error;
    const parsed = fetched.body;
    if (!Array.isArray(parsed)) {
      logWorkerEvent({
        scope: "lib",
        level: "warn",
        event: "alchemy_block_timestamp_batch_non_array_response",
        ...rpcDiagnostic(alchemyUrl, "block timestamp batch returned a non-array JSON body"),
        metadata: { method: "eth_getBlockByNumber", batchSize: batch.length },
      });
      return missingAll();
    }

    const headers = new Map<number, { number: number; hash: string; timestamp: number }>();
    let issueCount = fetched.invalidRows;
    for (const [requestIndex, row] of fetched.rows) {
      const rpc = row as JsonRpcResponse<{ number: string; timestamp: string; hash: string }>;
      if (rpc.error) {
        issueCount++;
        continue;
      }

      const block = rpc.result;
      const numberQuantity = parseQuantityHex(block?.number);
      const timestampQuantity = parseQuantityHex(block?.timestamp);
      const number = numberQuantity == null ? null : Number(numberQuantity);
      const timestamp = timestampQuantity == null ? null : Number(timestampQuantity);
      if (number === batch[requestIndex] && Number.isSafeInteger(number) &&
          timestamp !== null && Number.isSafeInteger(timestamp) && timestamp > 0 &&
          typeof block?.hash === "string" && /^0x[0-9a-f]{64}$/i.test(block.hash)) {
        headers.set(number, { number, timestamp, hash: block.hash.toLowerCase() });
      } else {
        issueCount++;
      }
    }

    const timestamps = new Map([...headers].map(([number, header]) => [number, header.timestamp]));
    const blockHashes = new Map([...headers].map(([number, header]) => [number, header.hash]));

    if (batch.some((block) => !timestamps.has(block))) issueCount++;
    return { timestamps, blockHashes, issueCount };
  } catch (e) {
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "alchemy_block_timestamp_batch_fetch_failed",
      ...rpcDiagnostic(alchemyUrl, "block timestamp batch fetch failed"),
      metadata: { method: "eth_getBlockByNumber", batchSize: batch.length },
      error: e,
    });
    return missingAll();
  }
}

/**
 * The persistent timestamp cache only saves RPC calls, so an overloaded D1 read
 * or write is a cache miss, not a reason to fail the run: the resolved RPC
 * timestamps stay authoritative. Aborts and every other error still propagate.
 */
function isOptionalTimestampCacheD1Error(err: unknown): boolean {
  return isRetriableD1OverloadError(err) || isD1ResourceWindowError(err);
}

export async function resolveBlockTimestamps(
  alchemyUrl: string,
  blockNumbers: number[],
  budget: SubrequestBudget,
  options?: ResolveBlockTimestampOptions,
): Promise<Map<number, number>> {
  const timestamps = new Map<number, number>();
  if (blockNumbers.length === 0) return timestamps;

  const uniqueBlocks = [...new Set(blockNumbers)].filter((b) => Number.isFinite(b) && b >= 0);
  const localCache = options?.localCache;
  const persistentCache = options?.persistentCache;
  const nowSec = Math.floor(Date.now() / 1000);
  const expectedHash = (block: number) => options?.blockHashes?.get(block)?.toLowerCase();
  const localKey = (block: number) => `${block}:${expectedHash(block) ?? "unverified"}`;

  for (const block of uniqueBlocks) {
    const cached = localCache?.get(localKey(block));
    if (cached != null) {
      timestamps.set(block, cached);
    }
  }

  let unresolved = uniqueBlocks.filter((block) => !timestamps.has(block));

  if (persistentCache && unresolved.length > 0) {
    const maxAgeSec = persistentCache.maxAgeSec ?? ALCHEMY_BLOCK_TIMESTAMP_CACHE_POLICY.ttlSec;
    const cutoff = nowSec - maxAgeSec;
    const timeout = options?.deadlineMs != null ? createTimeoutSignal({
      timeoutMs: Math.max(0, options.deadlineMs - Date.now()),
      timeoutReason: "Block timestamp cache deadline exceeded",
      parentSignal: options.signal,
    }) : undefined;
    try {
      for (let i = 0; i < unresolved.length; i += TIMESTAMP_CACHE_READ_CHUNK) {
        throwIfAborted(options?.signal);
        const batchBlocks = unresolved.slice(i, i + TIMESTAMP_CACHE_READ_CHUNK);
        const blockInClause = buildInClause(batchBlocks);
        const rows = await runWithOverloadRetry(() => {
          if (options?.deadlineMs != null && Date.now() >= options.deadlineMs) {
            throw new Error("Block timestamp cache deadline exceeded");
          }
          return persistentCache.db
            .prepare(
              `SELECT block_number, timestamp, block_hash
               FROM block_timestamp_cache
               WHERE chain_id = ?
                 AND updated_at >= ?
                 AND block_number IN (${blockInClause.sql})`,
            )
            .bind(persistentCache.chainId, cutoff, ...blockInClause.binds)
            .all<{ block_number: number; timestamp: number; block_hash: string | null }>();
        }, 1, timeout?.signal ?? options?.signal, { waitOutResourceWindow: true });

        for (const row of rows.results ?? []) {
          if (expectedHash(row.block_number) != null && row.block_hash?.toLowerCase() !== expectedHash(row.block_number)) continue;
          timestamps.set(row.block_number, row.timestamp);
          localCache?.set(localKey(row.block_number), row.timestamp);
        }
      }
    } catch (err) {
      rethrowIfAborted(err, timeout?.signal ?? options?.signal);
      if (!isOptionalTimestampCacheD1Error(err)) throw err;
      logWorkerEvent({
        scope: "lib",
        level: "warn",
        event: "alchemy_block_timestamp_cache_read_failed",
        message: "Block timestamp cache read failed; resolving the remaining timestamps from RPC",
        provider: rpcProvider(alchemyUrl).provider,
        metadata: { chainId: persistentCache.chainId, blocks: unresolved.length },
        error: err,
      });
    } finally {
      timeout?.dispose();
    }
    unresolved = uniqueBlocks.filter((block) => !timestamps.has(block));
  }

  const freshResolvedForCache = new Map<number, number>();
  const freshHashes = new Map<number, string>();
  let fetchIssues = 0;
  let remotePending = unresolved;
  for (const batchSize of TIMESTAMP_RETRY_BATCH_SIZES) {
    if (remotePending.length === 0) break;
    const stillMissing: number[] = [];

    for (let i = 0; i < remotePending.length; i += batchSize) {
      throwIfAborted(options?.signal);
      if (options?.deadlineMs != null && Date.now() >= options.deadlineMs) {
        stillMissing.push(...remotePending.slice(i));
        break;
      }
      if (budgetExhausted(budget)) {
        stillMissing.push(...remotePending.slice(i));
        break;
      }

      const batch = remotePending.slice(i, i + batchSize);
      const timeoutMs =
        options?.deadlineMs != null ? Math.max(1, options.deadlineMs - Date.now()) : ALCHEMY_RPC_TIMEOUT_MS;
      const result = await fetchBlockTimestampBatch(
        alchemyUrl,
        batch,
        options?.signal,
        timeoutMs,
        () => claimBudgetSlot(budget),
        options?.deadlineMs,
        () => !budgetExhausted(budget),
      );
      fetchIssues += result.issueCount;
      for (const [block, ts] of result.timestamps) {
        const hash = result.blockHashes.get(block);
        if (expectedHash(block) != null && hash !== expectedHash(block)) continue;
        timestamps.set(block, ts);
        localCache?.set(localKey(block), ts);
        freshResolvedForCache.set(block, ts);
        if (hash) freshHashes.set(block, hash);
      }
      stillMissing.push(...batch.filter((block) => !timestamps.has(block)));
    }

    remotePending = stillMissing;
    if (budgetExhausted(budget)) break;
  }

  if (fetchIssues > 0) {
    const totalNeeded = uniqueBlocks.length;
    const stillMissing = uniqueBlocks.filter((b) => !timestamps.has(b)).length;
    if (stillMissing > 0) {
      logWorkerEvent({
        scope: "lib",
        level: "warn",
        event: "alchemy_block_timestamp_resolution_incomplete",
        ...rpcDiagnostic(alchemyUrl, "block timestamp resolution was incomplete"),
        metadata: { stillMissing, totalNeeded, fetchIssues },
      });
    }
  }

  if (persistentCache && freshResolvedForCache.size > 0) {
    const stmts = [...freshResolvedForCache.entries()].map(([block, ts]) =>
      persistentCache.db
        .prepare(
          `INSERT OR REPLACE INTO block_timestamp_cache
            (chain_id, block_number, timestamp, updated_at, block_hash)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(persistentCache.chainId, block, ts, nowSec, freshHashes.get(block) ?? null),
    );
    try {
      await batchExecute(persistentCache.db, stmts, {
        chunkSize: TIMESTAMP_CACHE_READ_CHUNK,
        signal: options?.signal,
      });
    } catch (err) {
      rethrowIfAborted(err, options?.signal);
      if (!isOptionalTimestampCacheD1Error(err)) throw err;
      logWorkerEvent({
        scope: "lib",
        level: "warn",
        event: "alchemy_block_timestamp_cache_write_failed",
        message: "Block timestamp cache write failed; returning the resolved timestamps",
        provider: rpcProvider(alchemyUrl).provider,
        metadata: { chainId: persistentCache.chainId, rows: stmts.length },
        error: err,
      });
    }
  }

  return timestamps;
}
