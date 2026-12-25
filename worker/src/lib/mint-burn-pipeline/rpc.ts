import { buildAlchemyUrl, fetchAlchemyLogs, fetchAlchemyLogsMultiAddress, getAlchemyBlockNumber, resolveBlockTimestamps,
  type AlchemyLogEntry, type AlchemyLogsFetchResult, type AlchemyTopicFilter, type ResolveBlockTimestampOptions } from "../alchemy-logs";
import { createMintBurnLogIdentityValidator, type MintBurnLogIdentityValidator } from "../mint-burn-log-identity";
import type { ChainRpcConfig, RpcEndpoint } from "../chain-registry";
import { throwIfAborted } from "../abort";
import { budgetExhausted, type SubrequestBudget } from "../evm-logs";
import { fetchEvmBlockHeader, type EvmBlockHeader } from "../evm-rpc";
import { TronRpcError, type TronJsonRpcReader } from "../tron-jsonrpc";
import { mintBurnFinalizedHeadMaxAgeSec } from "../mint-burn-health-config";

export function mintBurnAlchemyEndpoint(url: string): RpcEndpoint {
  return { url, operator: "alchemy", keyed: true, position: "registry", stateHistory: "archive", logsHistory: "full" };
}

function isAdmittedMintBurnDwellirEndpoint(endpoint: RpcEndpoint): boolean {
  return endpoint.operator === "dwellir"
    && endpoint.position === "registry"
    && !endpoint.routingDisabled
    && endpoint.logsHistory === "full"
    && endpoint.finalizedTagUnsupported !== true;
}

/** True iff `chainId` has at least one admitted mint/burn RPC endpoint under the supplied keys/registry. */
export function hasAdmittedMintBurnRpc(chainId: string, apiKey: string,
  chainRpcs?: ReadonlyMap<string, ChainRpcConfig>): boolean {
  if (chainId === "tron") return true;
  const chainEndpoints = chainRpcs?.get(chainId)?.endpoints ?? [];
  if (chainEndpoints.some(isAdmittedMintBurnDwellirEndpoint)) return true;
  return Boolean(apiKey && buildAlchemyUrl(chainId, apiKey));
}

/**
 * The supplied map must be the scheduled runtime's already-admitted map; never builds Dwellir.
 * Chains outside ALCHEMY_CHAINS require an admitted registry-position Dwellir full-logs route
 * with finalized-tag support (excluding supplemental routes, retained-only chains such as monad,
 * and finalizedTagUnsupported chains such as viction).
 */
export function mintBurnRpcEndpoints(chainId: string, apiKey: string,
  chainRpcs?: ReadonlyMap<string, ChainRpcConfig>): readonly RpcEndpoint[] {
  if (chainId === "tron") return [];
  const chainEndpoints = chainRpcs?.get(chainId)?.endpoints ?? [];
  const dwellir = chainEndpoints.find(isAdmittedMintBurnDwellirEndpoint);
  const incumbentAlchemyUrl = apiKey ? buildAlchemyUrl(chainId, apiKey) : null;
  if (incumbentAlchemyUrl) {
    // Log/header support does not imply arbitrary historical state. Conservation
    // filters its separate hash-pinned state phase by stateHistory.
    const incumbent = chainEndpoints.find((endpoint) => endpoint.url === incumbentAlchemyUrl);
    const alchemy = { ...mintBurnAlchemyEndpoint(incumbentAlchemyUrl),
      ...(incumbent?.finalizedTagUnsupported ? { finalizedTagUnsupported: true } : {}) };
    return dwellir ? [dwellir, alchemy] : [alchemy];
  }
  if (!dwellir) {
    throw new Error(`No admitted mint/burn RPC endpoints for ${chainId}`);
  }
  // Secondary Alchemy failover behind Dwellir on CCIP_ARCHIVE_ALCHEMY_CHAINS (e.g. berachain, ink, xlayer):
  // retain the registry endpoint's measured maxLogBlockSpan verbatim.
  const secondaryAlchemy = chainEndpoints.find(
    (endpoint) =>
      endpoint.operator === "alchemy"
      && endpoint.position === "registry"
      && !endpoint.routingDisabled
      && endpoint.logsHistory === "full"
      && endpoint.finalizedTagUnsupported !== true,
  );
  return secondaryAlchemy ? [dwellir, secondaryAlchemy] : [dwellir];
}

/** CHAIN owns tag capability admission and strict number/hash/timestamp validation. */
export async function getMintBurnFinalizedHead(chainId: string, endpoints: readonly RpcEndpoint[],
  budget: SubrequestBudget, signal?: AbortSignal, tronReader?: TronJsonRpcReader,
  deadlineMs?: number): Promise<EvmBlockHeader | null> {
  if (chainId === "tron") {
    const block = await tronReader?.getSolidHead();
    return block ? { ...block, hash: block.hash as `0x${string}` } : null;
  }
  return fetchEvmBlockHeader(chainId, "finalized", {
    chainRpcs: new Map([[chainId, { chainId, chainName: chainId, type: "evm", endpoints, explorerUrl: "" }]]),
    signal,
    deadlineMs,
    maxRetries: 0,
    // A provider serving a cached finalized tag must not certify `up-to-date`.
    // Rejection leaves the chain without a head, so the existing finality
    // coverage path degrades the run instead of treating the range as empty.
    minTimestampSec: Math.floor(Date.now() / 1000) - mintBurnFinalizedHeadMaxAgeSec(chainId),
    beforeRequest: () => {
      throwIfAborted(signal);
      if (budgetExhausted(budget)) return false;
      budget.count++;
      return true;
    },
  });
}

export function validateMintBurnLogRange(result: AlchemyLogsFetchResult | null, contractAddress: string,
  topics: readonly AlchemyTopicFilter[], fromBlock: number, toBlock: number,
  priorLogs: readonly AlchemyLogEntry[] = []): AlchemyLogsFetchResult | null {
  if (!result) return null;
  const identity = createMintBurnLogIdentityValidator();
  try {
    for (const log of priorLogs) identity.validate(log, contractAddress, [], fromBlock, toBlock);
    const logs = result.logs.filter((log) => identity.validate(log, contractAddress, topics, fromBlock, toBlock));
    const scannedToBlock = Math.max(fromBlock - 1, Math.min(toBlock, result.scannedToBlock));
    return { ...result, logs, scannedToBlock };
  } catch (error) {
    // Dropping one invalid row cannot certify an otherwise complete response.
    return { ...result, logs: [], complete: false, scannedToBlock: fromBlock - 1,
      failureReason: error instanceof Error ? error.message : "invalid-raw-log" };
  }
}

export interface MintBurnMultiAddressLogsResult {
  /** Per-lowercase-address complete, identity-validated fetch results with isolated log arrays. */
  resultsByAddress: Map<string, AlchemyLogsFetchResult>;
  calls: number;
  forkConflict?: boolean;
}

/**
 * Multi-address eth_getLogs prefetch with shared identity & cross-blockHash validation
 * across address-split halves, block-range pages, failover endpoints and mint/burn directions.
 * Returns only proven complete per-address results; incomplete addresses are omitted so
 * callers fall back cleanly to single-address scanning.
 */
export async function fetchMintBurnLogsMultiAddress(
  endpoints: readonly RpcEndpoint[],
  contractAddresses: readonly string[],
  topics: AlchemyTopicFilter[],
  fromBlock: number,
  toBlock: number,
  budget: SubrequestBudget,
  signal?: AbortSignal,
  options?: {
    deadlineMs?: number;
    maxCalls?: number;
    endpointHeads?: Map<string, number>;
    validator?: MintBurnLogIdentityValidator;
  },
): Promise<MintBurnMultiAddressLogsResult> {
  const uniqueAddresses = [...new Set(contractAddresses.map((address) => address.toLowerCase()))];
  if (endpoints.length === 0 || uniqueAddresses.length === 0) {
    return { resultsByAddress: new Map(), calls: 0 };
  }

  const validator = options?.validator ?? createMintBurnLogIdentityValidator();
  let remainingCalls = options?.maxCalls != null ? Math.max(0, Math.floor(options.maxCalls)) : Number.MAX_SAFE_INTEGER;
  let totalCalls = 0;
  let pendingAddresses = [...uniqueAddresses];
  const provenByAddress = new Map<string, AlchemyLogsFetchResult>();

  const validateCompletedBatch = (
    batchResults: Map<string, AlchemyLogsFetchResult>,
    requested: readonly string[],
  ): { accepted: string[]; forkConflict: boolean } => {
    const completedAddresses = requested.filter((addr) => batchResults.get(addr)?.complete === true);
    if (completedAddresses.length === 0) return { accepted: [], forkConflict: false };
    const completedSet = new Set(completedAddresses);
    const combinedLogs: AlchemyLogEntry[] = [];
    for (const addr of completedAddresses) {
      combinedLogs.push(...batchResults.get(addr)!.logs);
    }
    try {
      const validated = validator.validateBatch(combinedLogs, completedSet, topics, fromBlock, toBlock);
      const buckets = new Map<string, AlchemyLogEntry[]>(completedAddresses.map((addr) => [addr, []]));
      for (const log of validated) {
        buckets.get(log.address.toLowerCase())!.push(log);
      }
      for (const addr of completedAddresses) {
        const raw = batchResults.get(addr)!;
        provenByAddress.set(addr, {
          logs: buckets.get(addr)!.slice(),
          complete: true,
          scannedToBlock: Math.max(fromBlock - 1, Math.min(toBlock, raw.scannedToBlock)),
          calls: raw.calls,
          maxDepth: raw.maxDepth,
        });
      }
      return { accepted: completedAddresses, forkConflict: false };
    } catch (error) {
      const reason = error instanceof Error ? error.message : "invalid-raw-log";
      return { accepted: [], forkConflict: reason === "inconsistent-log-block-hash" };
    }
  };

  if (endpoints.length === 1) {
    if (remainingCalls <= 0 || budgetExhausted(budget) || (options?.deadlineMs != null && Date.now() >= options.deadlineMs)) {
      return { resultsByAddress: new Map(), calls: 0 };
    }
    const endpoint = endpoints[0]!;
    const batch = await fetchAlchemyLogsMultiAddress(
      endpoint.url, pendingAddresses, topics, fromBlock, toBlock, budget, signal,
      {
        ...(options?.deadlineMs != null ? { deadlineMs: options.deadlineMs } : {}),
        maxSplitCalls: remainingCalls,
        endpoint,
        respectEndpointLogSpan: true,
      },
    );
    totalCalls += batch.calls;
    const outcome = validateCompletedBatch(batch.resultsByAddress, pendingAddresses);
    if (outcome.forkConflict) {
      provenByAddress.clear();
      return { resultsByAddress: new Map(), calls: totalCalls, forkConflict: true };
    }
    return { resultsByAddress: provenByAddress, calls: totalCalls };
  }

  for (const endpoint of endpoints) {
    throwIfAborted(signal);
    if (pendingAddresses.length === 0 || remainingCalls <= 0 || budgetExhausted(budget)
      || (options?.deadlineMs != null && Date.now() >= options.deadlineMs)) break;

    let endpointHead = options?.endpointHeads?.get(endpoint.url);
    if (endpointHead == null) {
      if (remainingCalls <= 1) break;
      const before = budget.count;
      const head = await getAlchemyBlockNumber(endpoint.url, budget, signal, options?.deadlineMs);
      const headCalls = budget.count - before;
      totalCalls += headCalls;
      remainingCalls -= headCalls;
      if (head == null || !Number.isSafeInteger(head) || head < 0) continue;
      endpointHead = head;
      options?.endpointHeads?.set(endpoint.url, endpointHead);
    }
    if (endpointHead < toBlock || remainingCalls <= 0) continue;

    const batch = await fetchAlchemyLogsMultiAddress(
      endpoint.url, pendingAddresses, topics, fromBlock, toBlock, budget, signal,
      {
        ...(options?.deadlineMs != null ? { deadlineMs: options.deadlineMs } : {}),
        maxSplitCalls: remainingCalls,
        endpoint,
        headBlock: endpointHead,
        respectEndpointLogSpan: true,
      },
    );
    totalCalls += batch.calls;
    remainingCalls -= batch.calls;

    const outcome = validateCompletedBatch(batch.resultsByAddress, pendingAddresses);
    if (outcome.forkConflict) {
      provenByAddress.clear();
      return { resultsByAddress: new Map(), calls: totalCalls, forkConflict: true };
    }
    if (outcome.accepted.length > 0) {
      const acceptedSet = new Set(outcome.accepted);
      pendingAddresses = pendingAddresses.filter((addr) => !acceptedSet.has(addr));
    }
  }

  return { resultsByAddress: provenByAddress, calls: totalCalls };
}

/** Resume only at the proven contiguous frontier, discarding logs beyond an unproven gap. */
export async function fetchMintBurnLogs(endpoints: readonly RpcEndpoint[], contractAddress: string,
  topics: AlchemyTopicFilter[], fromBlock: number, toBlock: number, budget: SubrequestBudget,
  signal?: AbortSignal, options?: { deadlineMs?: number; endpointHeads?: Map<string, number>; tronReader?: TronJsonRpcReader;
    /** Other directional replies in this attempt, for cross-query duplicate consistency. */
    priorLogs?: readonly AlchemyLogEntry[] }): Promise<AlchemyLogsFetchResult | null> {
  if (options?.tronReader) {
    if (topics.length !== 1 || topics[0].index !== 0) throw new Error("Unsupported Tron mint/burn topic filter");
    const before = budget.count;
    const topic = topics[0].value;
    let result;
    try {
      result = await options.tronReader.getLogs(contractAddress, typeof topic === "string" ? [topic] : [...topic], fromBlock, toBlock);
    } catch (error) {
      throwIfAborted(signal);
      return { logs: [], complete: false, scannedToBlock: fromBlock - 1,
        calls: budget.count - before, maxDepth: 0,
        failureReason: error instanceof TronRpcError ? error.reason : "tron-rpc-read-failed" };
    }
    const hex = (value: number) => `0x${value.toString(16)}`;
    return { logs: result.logs.map((log) => ({ ...log, blockNumber: hex(log.blockNumber),
      transactionIndex: hex(log.transactionIndex), logIndex: hex(log.logIndex), removed: false })),
      complete: result.complete && result.scannedToBlock >= toBlock, scannedToBlock: result.scannedToBlock,
      calls: budget.count - before, maxDepth: result.maxSplitDepth, failureReason: result.reason ?? undefined };
  }
  if (endpoints.length === 1) {
    const endpoint = endpoints[0]!;
    const needsEndpointOptions = endpoint.operator === "dwellir"
      || endpoint.maxLogBlockSpan != null
      || endpoint.maxLogResults != null;
    const logOptions = options?.deadlineMs != null || needsEndpointOptions
      ? {
          ...(options?.deadlineMs != null ? { deadlineMs: options.deadlineMs } : {}),
          ...(needsEndpointOptions ? { endpoint, respectEndpointLogSpan: true } : {}),
        }
      : undefined;
    return validateMintBurnLogRange(await fetchAlchemyLogs(endpoint.url, contractAddress, topics, fromBlock, toBlock, budget, signal, logOptions),
      contractAddress, topics, fromBlock, toBlock, options?.priorLogs);
  }
  let combined: AlchemyLogsFetchResult | null = null;
  let start = fromBlock;
  for (const endpoint of endpoints) {
    throwIfAborted(signal);
    if (budgetExhausted(budget) || (options?.deadlineMs != null && Date.now() >= options.deadlineMs)) break;
    // Reuse only this endpoint's own run-local head, never another provider's ceiling.
    // Every scan is capped to the run's initial head, so a later head read adds no coverage.
    const endpointHead = options?.endpointHeads?.get(endpoint.url)
      ?? await getAlchemyBlockNumber(endpoint.url, budget, signal, options?.deadlineMs);
    if (endpointHead == null || !Number.isSafeInteger(endpointHead) || endpointHead < 0) continue;
    options?.endpointHeads?.set(endpoint.url, endpointHead);
    const endpointTo = Math.min(toBlock, endpointHead);
    if (endpointTo < start) {
      combined ??= { logs: [], complete: false, scannedToBlock: start - 1, calls: 0, maxDepth: 0,
        failureReason: "provider-head-lag" };
      continue;
    }
    const result = validateMintBurnLogRange(await fetchAlchemyLogs(endpoint.url, contractAddress, topics, start, endpointTo, budget, signal,
      { ...(options?.deadlineMs != null ? { deadlineMs: options.deadlineMs } : {}),
        endpoint, headBlock: endpointHead, respectEndpointLogSpan: true }),
      contractAddress, topics, start, endpointTo);
    if (!result) continue;
    if (result.complete && endpointTo < toBlock) {
      result.complete = false;
      result.failureReason = "provider-head-lag";
    }
    // Only the contiguous prefix can be retained across provider attempts.
    const provenLogs = result.complete ? result.logs : result.logs.filter((log) => Number(log.blockNumber) <= result.scannedToBlock);
    if (!combined) combined = { ...result, logs: provenLogs };
    else {
      combined.logs.push(...provenLogs);
      combined.calls += result.calls;
      combined.maxDepth = Math.max(combined.maxDepth, result.maxDepth);
      combined.scannedToBlock = result.scannedToBlock;
      combined.complete = result.complete;
      combined.failureReason = result.failureReason;
    }
    if (result.complete) return validateMintBurnLogRange(combined, contractAddress, topics, fromBlock, toBlock, options?.priorLogs);
    start = Math.max(start, result.scannedToBlock + 1);
  }
  return validateMintBurnLogRange(combined, contractAddress, topics, fromBlock, toBlock, options?.priorLogs);
}

export async function resolveMintBurnBlockTimestamps(endpoints: readonly RpcEndpoint[], blocks: number[],
  budget: SubrequestBudget, options?: ResolveBlockTimestampOptions & { tronReader?: TronJsonRpcReader }): Promise<Map<number, number>> {
  const resolved = new Map<number, number>();
  if (options?.tronReader) {
    for (const number of [...new Set(blocks)]) {
      throwIfAborted(options.signal);
      try {
        const block = await options.tronReader.getBlock(number);
        const expectedHash = options.blockHashes?.get(number);
        if (expectedHash !== undefined && expectedHash.toLowerCase() !== block.hash) continue;
        resolved.set(number, block.timestamp);
      } catch {
        throwIfAborted(options.signal);
        if (budgetExhausted(budget) || (options.deadlineMs != null && Date.now() >= options.deadlineMs)) break;
      }
    }
    return resolved;
  }
  for (const endpoint of endpoints) {
    throwIfAborted(options?.signal);
    const pending = blocks.filter((block) => !resolved.has(block));
    if (pending.length === 0 || budgetExhausted(budget)) break;
    const timestamps = await resolveBlockTimestamps(endpoint.url, pending, budget, options);
    for (const [block, timestamp] of timestamps) resolved.set(block, timestamp);
  }
  return resolved;
}
