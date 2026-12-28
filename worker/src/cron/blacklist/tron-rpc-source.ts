import { canonicalTronAddress } from "@shared/lib/tron-address";
import { type RateLimitedFetch } from "../../lib/evm-logs";
import { getBlacklistEventByTopic, type ContractEventConfig } from "../../lib/blacklist-contracts";
import { buildBlacklistRow, type BlacklistRow, type TronScanTelemetry } from "../../lib/blacklist/shared";
import { decodeBlacklistEvmPayload, type BlacklistEvmPayload } from "../../lib/blacklist/evm-payload";
import { BlacklistDecodeError } from "../../lib/blacklist/decode-quarantine";
import {
  blacklistBudgetStop,
  blacklistCatchUpReserveReached,
  createCappedBlacklistSubrequestBudget,
  type BlacklistRunBudget,
} from "../../lib/blacklist/run-budget";
import { TronJsonRpcReader, TronRpcError, type TronRpcLog } from "../../lib/tron-jsonrpc";
import { throwIfAborted } from "../../lib/abort";
import { TRON_RPC_MAX_BLOCK_SPAN } from "@shared/lib/tron-jsonrpc";
import { fetchTronEventsIncremental, TRON_INDEXING_SAFETY_MS,
  type FetchTronEventsIncrementalResult } from "./tron-source";

const MAX_TRON_RPC_WINDOWS_PER_SCAN = 3;
/** Opt-in RPC bootstraps cover tens of millions of blocks; past the ordinary cap they leave the catch-up reserve. */
const MAX_TRON_RPC_BOOTSTRAP_WINDOWS_PER_SCAN = 200;
/** A quiet window costs one log read, so dating every boundary would double the scan. Every stop dates its own. */
const TRON_BOUNDARY_HEADER_WINDOW_INTERVAL = 10;

export function parseTronRpcEvent(
  config: ContractEventConfig, log: TronRpcLog, timestamp: number, transactionLogIndex: number,
): BlacklistRow[] {
  const topic0 = log.topics[0]?.toLowerCase();
  const event = getBlacklistEventByTopic(config, topic0, log.topics);
  if (!event) {
    const filteredEvents = topic0 != null
      ? config.events.filter((candidate) => candidate.topicHash === topic0 && candidate.indexedTopicFilter != null)
      : [];
    if (filteredEvents.length > 0 && filteredEvents.every((candidate) => {
      const actual = log.topics[candidate.indexedTopicFilter!.index];
      return typeof actual === "string" && /^0x[0-9a-f]{64}$/i.test(actual);
    })) {
      return [];
    }
    throw new TronRpcError("tron-rpc-unknown-event");
  }

  let payload: BlacklistEvmPayload;
  try {
    payload = decodeBlacklistEvmPayload(event, log, config.decimals);
  } catch (error) {
    if (error instanceof BlacklistDecodeError) {
      if (error.reason === "invalid-direction-bool") throw new TronRpcError("tron-rpc-invalid-direction-bool");
      if (error.reason === "invalid-address-array") throw new TronRpcError("tron-rpc-invalid-address-array");
      throw new TronRpcError("tron-rpc-invalid-event-address");
    }
    throw error;
  }

  if (event.hasAmount && (payload.amount == null || !Number.isFinite(payload.amount))) {
    throw new TronRpcError("tron-rpc-invalid-event-amount");
  }

  const txHash = log.transactionHash.slice(2);
  if (!/^[0-9a-f]{64}$/i.test(txHash)
    || !Number.isSafeInteger(transactionLogIndex) || transactionLogIndex < 0
    || !Number.isSafeInteger(log.blockNumber) || log.blockNumber < 0
    || !Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new TronRpcError("tron-rpc-invalid-log-identity");
  }

  const isBatch = Array.isArray(payload.address);
  const rawAddresses: readonly string[] = Array.isArray(payload.address) ? payload.address : [payload.address];
  return rawAddresses.map((rawAddress, index) => {
    const address = canonicalTronAddress(rawAddress);
    if (!address) throw new TronRpcError("tron-rpc-invalid-event-address");
    const arraySuffix = isBatch ? `-${index}` : "";
    const row = buildBlacklistRow({
      id: `${config.chain.chainId}-${txHash}-${transactionLogIndex}${arraySuffix}`,
      stablecoin: config.stablecoin,
      chain: config.chain,
      eventType: payload.eventType,
      address,
      amount: isBatch ? null : payload.amount,
      txHash,
      blockNumber: log.blockNumber,
      timestamp,
      contractAddress: config.contractAddress,
      configKey: config.configKey,
      eventSignature: event.signature,
      eventTopic0: log.topics[0] ?? null,
    });
    row.transaction_index = log.transactionIndex;
    return row;
  });
}

export async function fetchTronEventsWithRpc(options: {
  config: ContractEventConfig;
  apiKey: string | null;
  lastTimestampMs: number;
  runBudget: BlacklistRunBudget;
  rateLimit: RateLimitedFetch;
  signal?: AbortSignal;
  db?: D1Database;
  reader: TronJsonRpcReader;
  eventApiAllowed: boolean;
}): Promise<FetchTronEventsIncrementalResult> {
  const { config, reader, lastTimestampMs, runBudget, signal } = options;
  const before = { ...reader.calls };
  const successfulBefore = { ...reader.successfulCalls };
  const failureOffset = reader.failures.length;
  let safeHead = Math.max(0, Date.now() - TRON_INDEXING_SAFETY_MS);
  let reason: string | null = null;
  let scannedToTimestamp: number | null = null;
  // Last dated boundary: a later stop or failure cannot unprove it.
  let checkpoint: number | null = null;
  // Last fully hydrated block past the checkpoint; it becomes the cursor only once its header is read.
  let undatedTo: number | null = null;
  let maxSplitDepth = 0;
  const rows: BlacklistRow[] = [];
  let complete = false;
  let solidHeadValidated = false;
  const rpcBootstrap = config.tronRpcBootstrap === true;
  // The boundary header becomes the cursor, so it must move past the last proven one and stay inside the safe head.
  // A stop on the cursor's own block proves nothing new: it keeps its reason and yields no boundary. A bootstrap has
  // no cursor, so a zero header there is corrupt.
  let cursorBlock: number | null = null;
  const dateCheckpoint = async (): Promise<void> => {
    if (undatedTo == null) return;
    const block = undatedTo;
    undatedTo = null;
    const timestamp = (await reader.getBlock(block)).timestamp * 1000;
    if (lastTimestampMs > 0 && block === cursorBlock && timestamp === lastTimestampMs) return;
    if (timestamp <= (checkpoint ?? lastTimestampMs) || timestamp > safeHead) {
      throw new TronRpcError("tron-rpc-boundary-outside-window");
    }
    checkpoint = scannedToTimestamp = timestamp;
  };
  try {
    // The event API retains the existing unbounded-history bootstrap semantics
    // unless the contract explicitly opts into RPC bootstrap from startBlock.
    if (lastTimestampMs === 0 && !rpcBootstrap) throw new TronRpcError("tron-rpc-bootstrap-event-api");
    const bootstrapStartBlock = typeof config.startBlock === "number"
      && Number.isSafeInteger(config.startBlock) && config.startBlock > 0
      ? config.startBlock : null;
    if (lastTimestampMs === 0 && bootstrapStartBlock == null) {
      throw new TronRpcError("tron-rpc-missing-bootstrap-block");
    }
    safeHead = Math.min(safeHead, (await reader.getSolidHead()).timestamp * 1000);
    solidHeadValidated = true;
    if (lastTimestampMs > safeHead) throw new TronRpcError("tron-rpc-cursor-ahead");
    const from = lastTimestampMs === 0 ? bootstrapStartBlock! : await reader.findBlockAtTimestamp(lastTimestampMs);
    cursorBlock = from;
    const targetTo = Math.min((await reader.getSolidHead()).number, await reader.findBlockAtTimestamp(safeHead + 1) - 1);
    if (lastTimestampMs === 0 && from > targetTo) throw new TronRpcError("tron-rpc-cursor-ahead");
    const bootstrapWindowEnd = config.bootstrapWindows?.find(([, windowTo]) =>
      lastTimestampMs === 0 ? windowTo >= from : windowTo > from,
    )?.[1];
    const rangeCap = bootstrapWindowEnd != null ? Math.min(targetTo, bootstrapWindowEnd) : targetTo;
    const maxWindows = rpcBootstrap ? MAX_TRON_RPC_BOOTSTRAP_WINDOWS_PER_SCAN : MAX_TRON_RPC_WINDOWS_PER_SCAN;
    if (from > rangeCap) {
      complete = true;
      scannedToTimestamp = safeHead;
    }
    // Keep one request back: a spent budget must still be able to date the windows it paid for.
    const scanReader = reader.withBudget(
      createCappedBlacklistSubrequestBudget(runBudget.subrequestBudget, runBudget.subrequestBudget.limit - 1),
    );
    // Hydrate each bounded window before the next one consumes the shared request budget.
    for (let window = 0, start = from; start <= rangeCap; window++) {
      if (window >= maxWindows
        || (window >= MAX_TRON_RPC_WINDOWS_PER_SCAN && blacklistCatchUpReserveReached(runBudget))) break;
      const to = Math.min(rangeCap, start + TRON_RPC_MAX_BLOCK_SPAN - 1);
      const result = await scanReader.getLogs(config.contractAddress, config.events.map((event) => event.topicHash), start, to);
      reason = result.reason;
      maxSplitDepth = Math.max(maxSplitDepth, result.maxSplitDepth);
      let verifiedTo = result.scannedToBlock;
      const byBlock = new Map<number, TronRpcLog[]>();
      for (const log of result.logs) {
        const group = byBlock.get(log.blockNumber) ?? [];
        group.push(log);
        byBlock.set(log.blockNumber, group);
      }
      for (const [number, logs] of byBlock) {
        try {
          const block = await scanReader.getBlock(number);
          if (block.timestamp * 1000 < lastTimestampMs || block.timestamp * 1000 > safeHead) {
            throw new TronRpcError("tron-rpc-timestamp-outside-window");
          }
          const indices = await scanReader.getTransactionLogIndices(number, logs);
          const blockRows = logs.flatMap((log) => {
            const local = indices.get(log.logIndex);
            if (log.blockHash !== block.hash || local == null) throw new TronRpcError("tron-rpc-block-context-mismatch");
            return parseTronRpcEvent(config, log, block.timestamp, local);
          });
          rows.push(...blockRows);
        } catch (error) {
          throwIfAborted(signal);
          verifiedTo = number - 1;
          reason = error instanceof TronRpcError ? error.reason : "tron-rpc-decode-failed";
          break;
        }
      }
      complete = result.complete && verifiedTo === targetTo;
      if (complete) scannedToTimestamp = safeHead;
      else if (verifiedTo >= start) undatedTo = verifiedTo;
      if (complete || !result.complete || verifiedTo < to) break;
      // Only the remaining range is unread; the next window clears this if it runs.
      reason = "tron-rpc-range-budget";
      if ((window + 1) % TRON_BOUNDARY_HEADER_WINDOW_INTERVAL === 0) await dateCheckpoint();
      start = to + 1;
    }
    if (!complete) await dateCheckpoint();
    // Reads stop one request early to keep that header; only a spent budget is exhaustion.
    if (reason === "tron-rpc-budget-exhausted" && !blacklistBudgetStop(runBudget)) reason = "tron-rpc-range-budget";
    // The reserve and window caps are planned stops; an exhausted run must not read as one.
    if (reason === "tron-rpc-range-budget" && blacklistBudgetStop(runBudget)) reason = "tron-rpc-budget-exhausted";
    if (complete) await reader.getSolidHead();
  } catch (error) {
    throwIfAborted(signal);
    complete = false;
    reason = error instanceof TronRpcError ? error.reason : "tron-rpc-read-failed";
    const untrustedHead = reason === "tron-rpc-stale-solid-head" || reason === "tron-rpc-future-solid-head";
    if (!untrustedHead) {
      try {
        await dateCheckpoint();
      } catch {
        // The first failure keeps its reason; the cursor stays at the last dated boundary.
        throwIfAborted(signal);
      }
    }
    scannedToTimestamp = untrustedHead ? null : checkpoint;
    if (!solidHeadValidated) {
      reason = ["tron-rpc-stale-solid-head", "tron-rpc-future-solid-head"]
        .find((headReason) => reader.failures.slice(failureOffset).some((failure) => failure.endsWith(`:${headReason}`))) ?? reason;
    }
  }
  const telemetry: TronScanTelemetry = {
    source: "unavailable", dwellirCalls: reader.calls.dwellir - before.dwellir,
    trongridRpcCalls: reader.calls.trongrid - before.trongrid, eventApiCalls: 0,
    fallbackReason: reason ?? reader.failures[failureOffset] ?? null,
    trongridFailureReason: reader.failures.slice(failureOffset).find((failure) => failure.startsWith("trongrid:")) ?? null,
    orderRepairSkippedRows: rows.length, orderRepairSkipReason: rows.length ? "rpc-transaction-index-observed" : null,
    amountRepairSkippedRows: rows.filter((row) => row.amount_source === "event").length,
    amountRepairSkipReason: rows.some((row) => row.amount_source === "event") ? "rpc-event-amount-observed" : null,
  };
  const dwellir = reader.successfulCalls.dwellir > successfulBefore.dwellir;
  const trongrid = reader.successfulCalls.trongrid > successfulBefore.trongrid;
  telemetry.source = dwellir && trongrid ? "mixed-jsonrpc" : dwellir ? "dwellir-jsonrpc" : trongrid ? "trongrid-jsonrpc" : "unavailable";
  const rpcCalls = telemetry.dwellirCalls + telemetry.trongridRpcCalls;
  if (!complete && options.eventApiAllowed && !rpcBootstrap && reason !== "tron-rpc-cursor-ahead"
    && reason !== "tron-rpc-stale-solid-head"
    && reason !== "tron-rpc-future-solid-head"
    && reason !== "tron-rpc-range-budget"
    && Date.now() < runBudget.deadlineMs && runBudget.subrequestBudget.count < runBudget.subrequestBudget.limit) {
    const fallback = await fetchTronEventsIncremental(config, options.apiKey, lastTimestampMs,
      runBudget, options.rateLimit, signal, options.db, safeHead);
    telemetry.eventApiCalls = fallback.providerCalls;
    if (fallback.apiError) telemetry.trongridFailureReason = "trongrid-event-api-failed";
    if (!fallback.incomplete || scannedToTimestamp == null) {
      return { ...fallback, providerCalls: rpcCalls + fallback.providerCalls,
        maxSplitDepth, failureSamples: reason ? [reason] : [], tronRpc: { ...telemetry,
          source: "trongrid-events", orderRepairSkippedRows: 0, orderRepairSkipReason: null,
          amountRepairSkippedRows: 0, amountRepairSkipReason: null } };
    }
  }
  const localStop = !complete && (reason === "tron-rpc-budget-exhausted" || reason === "tron-rpc-range-budget");
  return {
    rows, maxBlock: scannedToTimestamp ?? lastTimestampMs, scannedToTimestamp, safeHead,
    incomplete: !complete, apiError: !complete && !localStop, ...(localStop ? { coverageOutcome: "incomplete" as const } : {}),
    topicCount: config.events.length, coveredTopicCount: scannedToTimestamp != null ? config.events.length : 0,
    providerCalls: rpcCalls + telemetry.eventApiCalls, usedRpcLogs: true, maxSplitDepth,
    failureSamples: reason ? [reason] : [], tronRpc: telemetry,
  };
}
