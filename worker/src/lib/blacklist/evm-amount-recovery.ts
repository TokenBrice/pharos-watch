import { DRPC_NETWORK } from "@shared/lib/drpc";
import { rethrowIfAborted, throwIfAborted } from "../abort";
import { fetchAlchemyLogs, type AlchemyLogEntry } from "../alchemy-logs";
import { decimalNumberFromBigInt } from "../bigint";
import type { ContractEventConfig } from "../blacklist-contracts";
import { getChainRpc, logScanRpcEndpoints, registryRpcEndpoints, type ChainRpcConfig } from "../chain-registry";
import { fetchEvmLogsForTopicWithCompleteness, type EtherscanLogEntry, type RateLimitedFetch } from "../evm-logs";
import { fetchEvmCodeStatusAtBlock, fetchEvmRpcBatch, isHexBytes, parseUint256Hex } from "../evm-rpc";
import { encodeBalanceOfCallData } from "../evm-selectors";
import { fetchEvmTokenBalanceRaw } from "./balance-providers";
import { requiresExplorerLogs } from "./shared";
import { blacklistRuntimeBudgetReached, blacklistSubrequestBudgetReached, type BlacklistRunBudget } from "./run-budget";
import type { BlacklistRecoveryErrorClass, BlacklistRecoveryProvider } from "./amount-recovery";

export const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
type TransferLog = Pick<EtherscanLogEntry, "address" | "topics" | "data" | "blockNumber" | "transactionHash" | "logIndex">
  & Partial<Pick<AlchemyLogEntry, "removed" | "blockHash">>;

/** Subrequest ceiling that preserves a sixth of `limit` for later maintenance stages. */
export function evmBracketProofSubrequestCeiling(
  runBudget: Pick<BlacklistRunBudget, "subrequestBudget">,
): number {
  const { limit } = runBudget.subrequestBudget;
  return Math.max(0, limit - Math.floor(limit / 6));
}

/** Leave a sixth of the run's subrequests for later repair, ledger and summary stages. */
export function evmBracketProofAdmitted(runBudget: BlacklistRunBudget): boolean {
  return runBudget.subrequestBudget.count < evmBracketProofSubrequestCeiling(runBudget);
}

/** Whether a bracket proof can read its transfer logs without the Etherscan fallback. */
export function hasRpcBracketLogSource(
  chainId: string, chainRpcs: Map<string, ChainRpcConfig> | undefined, drpcApiKey: string | null | undefined,
): boolean {
  return (!!drpcApiKey && DRPC_NETWORK[chainId] != null)
    || (chainRpcs != null && logScanRpcEndpoints(getChainRpc(chainRpcs, chainId)).length > 0);
}

export interface EvmBracketRow {
  id: string;
  address: string;
  block_number: number;
  tx_hash: string;
}

function eventLogIndex(row: EvmBracketRow, chainId: string): number | null {
  if (!/^0x[0-9a-f]{64}$/i.test(row.tx_hash)) return null;
  // Matches buildEvmBlacklistRow's canonical identity, including array element suffixes.
  const prefix = `${chainId}-${row.tx_hash.toLowerCase()}-`;
  if (!row.id.startsWith(prefix)) return null;
  const parts = row.id.slice(prefix.length).split("-");
  if (parts.length > 2) return null;
  const [index, suffix = "0"] = parts;
  if (!/^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(index) || !/^(?:0|[1-9][0-9]*)$/.test(suffix)) return null;
  return Number.isSafeInteger(Number(index)) && Number.isSafeInteger(Number(suffix)) ? Number(index) : null;
}

function validTransferLog(value: unknown, row: EvmBracketRow, config: ContractEventConfig): value is TransferLog {
  if (!value || typeof value !== "object") return false;
  const log = value as Record<string, unknown>;
  return typeof log.address === "string" && log.address.toLowerCase() === config.contractAddress.toLowerCase()
    && typeof log.blockNumber === "string" && /^0x[0-9a-f]+$/i.test(log.blockNumber)
    && Number(log.blockNumber) === row.block_number
    && (log.removed === undefined || log.removed === false)
    && typeof log.transactionHash === "string" && /^0x[0-9a-f]{64}$/i.test(log.transactionHash)
    && typeof log.logIndex === "string" && /^0x[0-9a-f]+$/i.test(log.logIndex)
    && Number.isSafeInteger(Number(log.logIndex))
    && Array.isArray(log.topics) && log.topics.length === 3
    && typeof log.topics[0] === "string" && log.topics[0].toLowerCase() === TRANSFER_TOPIC
    && log.topics.slice(1).every((topic: unknown) => typeof topic === "string" && /^0x0{24}[0-9a-f]{40}$/i.test(topic))
    && typeof log.data === "string" && /^0x[0-9a-f]{64}$/i.test(log.data)
    && (log.blockHash == null || (typeof log.blockHash === "string" && /^0x[0-9a-f]{64}$/i.test(log.blockHash)));
}

function validRpcTransferLog(value: unknown, row: EvmBracketRow, config: ContractEventConfig): value is AlchemyLogEntry {
  return validTransferLog(value, row, config) && value.removed === false
    && typeof value.blockHash === "string" && /^0x[0-9a-f]{64}$/i.test(value.blockHash)
    && "transactionIndex" in value && typeof value.transactionIndex === "string"
    && /^0x[0-9a-f]+$/i.test(value.transactionIndex) && Number.isSafeInteger(Number(value.transactionIndex));
}

/** Reconcile the complete block in raw units before attributing its prefix. */
export function reconcileEvmEventBalance(
  row: EvmBracketRow,
  config: ContractEventConfig,
  before: bigint,
  after: bigint,
  logs: readonly TransferLog[],
): bigint | null {
  const targetIndex = eventLogIndex(row, config.chain.chainId);
  if (targetIndex == null || before < 0n || after < 0n) return null;
  const address = row.address.toLowerCase();
  const unique = new Map<string, { index: number; delta: bigint; fingerprint: string }>();
  const positions = new Map<number, string>();
  let blockHash: string | undefined;
  for (const log of logs) {
    if (!validTransferLog(log, row, config)) return null;
    if (log.blockHash != null) {
      const hash = log.blockHash.toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(hash) || (blockHash != null && blockHash !== hash)) return null;
      blockHash = hash;
    }
    const from = `0x${log.topics[1].slice(-40).toLowerCase()}`;
    const to = `0x${log.topics[2].slice(-40).toLowerCase()}`;
    if (from !== address && to !== address) return null;
    const index = Number(log.logIndex);
    if (index === targetIndex) return null;
    const key = `${log.transactionHash.toLowerCase()}:${index}`;
    if (positions.has(index) && positions.get(index) !== key) return null;
    positions.set(index, key);
    const raw = BigInt(log.data);
    const fingerprint = `${from}:${to}:${raw}`;
    const previous = unique.get(key);
    if (previous && previous.fingerprint !== fingerprint) return null;
    unique.set(key, { index, delta: (to === address ? raw : 0n) - (from === address ? raw : 0n), fingerprint });
  }
  let balance = before;
  let atEvent = before;
  for (const log of [...unique.values()].sort((a, b) => a.index - b.index)) {
    balance += log.delta;
    if (balance < 0n) return null;
    if (log.index < targetIndex) atEvent = balance;
  }
  return balance === after ? atEvent : null;
}

export async function recoverEvmBracketAmount(options: {
  row: EvmBracketRow;
  config: ContractEventConfig;
  etherscanApiKey: string | null;
  drpcApiKey?: string | null;
  chainRpcs?: Map<string, ChainRpcConfig>;
  etherscanLimiter: RateLimitedFetch;
  runBudget: BlacklistRunBudget;
  signal?: AbortSignal;
  onProviderAttempt?: (provider: BlacklistRecoveryProvider) => void;
}): Promise<{ amount: number | null; lastErrorClass: BlacklistRecoveryErrorClass | null; lastProvider: BlacklistRecoveryProvider }> {
  const { row, config, runBudget, signal } = options;
  let lastProvider: BlacklistRecoveryProvider = "none";
  const failed = (lastErrorClass: BlacklistRecoveryErrorClass) => ({ amount: null, lastErrorClass, lastProvider });
  const budgetError = (): BlacklistRecoveryErrorClass | null => blacklistRuntimeBudgetReached(runBudget)
    ? "runtime_budget" : blacklistSubrequestBudgetReached(runBudget) ? "budget_exhausted" : null;
  const attempted = (provider: BlacklistRecoveryProvider) => {
    lastProvider = provider;
    options.onProviderAttempt?.(provider);
  };
  if (eventLogIndex(row, config.chain.chainId) == null || !Number.isSafeInteger(row.block_number)
    || row.block_number < 1 || !/^0x[0-9a-f]{40}$/i.test(row.address)) return failed("event_time_unreconciled");
  try {
    throwIfAborted(signal);
    // Equal balances can conceal transfers on opposite sides of the event.
    // The same legacy log gap affects both batched and sequential RPC reads.
    const explorerOnly = requiresExplorerLogs(config.chain.chainId, row.block_number);
    if (explorerOnly && !options.etherscanApiKey) return failed("provider_null");
    const rpc = options.chainRpcs && getChainRpc(options.chainRpcs, config.chain.chainId);
    const endpoints = explorerOnly ? [] : logScanRpcEndpoints(rpc);
    const network = DRPC_NETWORK[config.chain.chainId];
    const drpcUrl = !explorerOnly && options.drpcApiKey && network
      ? `https://lb.drpc.org/ogrpc?network=${network}&dkey=${options.drpcApiKey}` : null;
    const nonDwellirEndpoints = endpoints.filter((endpoint) => endpoint.operator !== "dwellir" && endpoint.url !== drpcUrl);
    const dwellirArchiveEndpoints = endpoints.filter(
      (endpoint) =>
        endpoint.operator === "dwellir"
        && endpoint.url !== drpcUrl
        && endpoint.stateHistory === "archive"
        && !endpoint.routingDisabled,
    );
    const dwellirOtherLogEndpoints = endpoints.filter(
      (endpoint) =>
        endpoint.operator === "dwellir"
        && endpoint.url !== drpcUrl
        && !(endpoint.stateHistory === "archive" && !endpoint.routingDisabled),
    );
    // Sequential log order: (1) dRPC, (2) non-Dwellir registry incumbents, (3) Dwellir archive, (4) other Dwellir.
    const batchTargets = [...nonDwellirEndpoints, ...dwellirArchiveEndpoints].map((endpoint) => ({
      url: endpoint.url, provider: "chain_rpc" as const, endpoint,
    }));
    const targets = [
      ...(drpcUrl ? [{ url: drpcUrl, provider: "drpc" as const, endpoint: undefined }] : []),
      ...batchTargets,
      ...dwellirOtherLogEndpoints.map((endpoint) => ({
        url: endpoint.url, provider: "chain_rpc" as const, endpoint,
      })),
    ];
    const addressTopic = `0x${row.address.slice(2).toLowerCase().padStart(64, "0")}`;
    const incumbentBalanceUrls = new Set(registryRpcEndpoints(rpc)
      .filter((endpoint) => endpoint.operator !== "dwellir").map((endpoint) => endpoint.url));
    for (const target of batchTargets) {
      // Batch only the intersection of eligible balance/log routes; noBatch stays sequential.
      // dRPC's free plan rejects batches over three calls, so this four-call proof would only burn a subrequest there.
      if (target.endpoint.noBatch || target.endpoint.operator === "drpc"
        || new URL(target.url).hostname.endsWith(".drpc.org")) continue;
      const eligible = target.endpoint.operator === "dwellir"
        ? target.endpoint.stateHistory === "archive"
          && target.endpoint.logsHistory === "full"
          && !target.endpoint.routingDisabled
        : incumbentBalanceUrls.has(target.url);
      if (!eligible) continue;
      throwIfAborted(signal);
      const stopped = budgetError();
      if (stopped) return failed(stopped);
      const data = encodeBalanceOfCallData(row.address);
      const blockTag = `0x${row.block_number.toString(16)}`;
      // Pin one registered endpoint per attempt. The registry context is required: without it the transport
      // cannot see the endpoint's capabilities and drops every Dwellir URL.
      const transport = {
        chainRpcs: options.chainRpcs, onlyRpcUrl: target.url, strictEnvelope: true, signal, deadlineMs: runBudget.deadlineMs, timeoutMs: 10_000, maxRetries: 0,
        beforeRequest: () => {
          if (budgetError()) return false;
          runBudget.subrequestBudget.count++;
          attempted(target.provider);
          return true;
        },
      };
      const values = await fetchEvmRpcBatch(config.chain.chainId, [
        { method: "eth_call", params: [{ to: config.contractAddress, data }, `0x${(row.block_number - 1).toString(16)}`] },
        { method: "eth_call", params: [{ to: config.contractAddress, data }, blockTag] },
        { method: "eth_getLogs", params: [{ address: config.contractAddress, fromBlock: blockTag, toBlock: blockTag,
          topics: [TRANSFER_TOPIC, addressTopic] }] },
        { method: "eth_getLogs", params: [{ address: config.contractAddress, fromBlock: blockTag, toBlock: blockTag,
          topics: [TRANSFER_TOPIC, null, addressTopic] }] },
      ], { ...transport, maxResponseBytes: 8 * 1024 * 1024 });
      throwIfAborted(signal);
      if (!values) continue;
      if (!isHexBytes(values[0]) || !isHexBytes(values[1])) continue;
      const after = parseUint256Hex(values[1]);
      const outgoing = values[2];
      const incoming = values[3];
      const maxLogResults = target.endpoint.maxLogResults;
      if (after == null || !Array.isArray(outgoing) || !Array.isArray(incoming)
        || (maxLogResults != null && (!Number.isSafeInteger(maxLogResults) || maxLogResults < 1
          || outgoing.length >= maxLogResults || incoming.length >= maxLogResults))
        || !outgoing.every((log): log is AlchemyLogEntry => validRpcTransferLog(log, row, config)
          && log.topics[1].toLowerCase() === addressTopic)
        || !incoming.every((log): log is AlchemyLogEntry => validRpcTransferLog(log, row, config)
          && log.topics[2].toLowerCase() === addressTopic)) continue;
      let before = parseUint256Hex(values[0]);
      if (values[0] === "0x") {
        // Empty return data is zero only when this endpoint proves the contract had no code yet.
        const code = await fetchEvmCodeStatusAtBlock(config.chain.chainId, config.contractAddress,
          row.block_number - 1, transport);
        throwIfAborted(signal);
        if (code.status === "absent") before = 0n;
      }
      if (before == null) continue;
      const amount = reconcileEvmEventBalance(row, config, before, after, [...outgoing, ...incoming]);
      return amount == null ? failed("event_time_unreconciled")
        : { amount: decimalNumberFromBigInt(amount, config.decimals), lastErrorClass: null, lastProvider };
    }
    const balances: bigint[] = [];
    for (const block of [row.block_number - 1, row.block_number]) {
      throwIfAborted(signal);
      const stopped = budgetError();
      if (stopped) return failed(stopped);
      const balance = await fetchEvmTokenBalanceRaw(config, row.address, block,
        options.etherscanApiKey, options.drpcApiKey ?? null, options.etherscanLimiter,
        runBudget.subrequestBudget, signal, options.chainRpcs,
        { deadlineMs: runBudget.deadlineMs, onProviderAttempt: attempted });
      throwIfAborted(signal);
      if (balance == null) return failed(budgetError() ?? "provider_null");
      balances.push(balance);
    }
    const logs: TransferLog[] = [];
    for (const index of [1, 2] as const) {
      // A provider that ignored the topic filter is a provider fault, not proof evidence.
      const filtered = (entries: readonly TransferLog[]) =>
        entries.every((log) => log.topics[index]?.toLowerCase() === addressTopic);
      let matched: TransferLog[] | null = null;
      for (const target of targets) {
        throwIfAborted(signal);
        const stopped = budgetError();
        if (stopped) return failed(stopped);
        attempted(target.provider);
        const result = await fetchAlchemyLogs(target.url, config.contractAddress,
          [{ index: 0, value: TRANSFER_TOPIC }, { index, value: addressTopic }],
          row.block_number, row.block_number, runBudget.subrequestBudget, signal,
          { deadlineMs: runBudget.deadlineMs, maxSplitCalls: 1, endpoint: target.endpoint });
        if (result?.complete && result.scannedToBlock === row.block_number && filtered(result.logs)) {
          matched = result.logs;
          break;
        }
      }
      if (matched == null && options.etherscanApiKey) {
        throwIfAborted(signal);
        const stopped = budgetError();
        if (stopped) return failed(stopped);
        attempted("etherscan");
        const result = await fetchEvmLogsForTopicWithCompleteness(config.chain.evmChainId!, config.contractAddress,
          TRANSFER_TOPIC, options.etherscanApiKey, row.block_number, row.block_number, 0,
          options.etherscanLimiter, runBudget.subrequestBudget, signal,
          Math.max(1, Math.min(10_000, runBudget.deadlineMs - Date.now())), { index, value: addressTopic },
          runBudget.deadlineMs);
        if (result.complete && result.scannedToBlock === row.block_number && filtered(result.logs)) matched = result.logs;
      }
      throwIfAborted(signal);
      if (matched == null) return failed(budgetError() ?? "provider_null");
      logs.push(...matched);
    }
    const amount = reconcileEvmEventBalance(row, config, balances[0], balances[1], logs);
    return amount == null ? failed("event_time_unreconciled")
      : { amount: decimalNumberFromBigInt(amount, config.decimals), lastErrorClass: null, lastProvider };
  } catch (error) {
    rethrowIfAborted(error, signal);
    return failed(budgetError() ?? "provider_null");
  }
}
