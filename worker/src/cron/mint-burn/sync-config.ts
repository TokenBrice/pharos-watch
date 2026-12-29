import type { MintBurnConservationRecord } from "@shared/types/status";
import { applyMintBurnRangeSupplyProof, completeMintBurnComplementaryFalseZeroProof, completeMintBurnRangeSupplyProof, mintBurnConservationFingerprint, completeMintBurnConservationAudit, conservationOnlyEventDefsFor, getMintBurnConservationEligibility, persistMintBurnConservation, readMintBurnConservationRecords, validateMintBurnParsedConservation, verifyPersistedMintBurnConservation, type ConservationBoundaryEvidence, type ConservationLogBatch } from "../../lib/mint-burn-conservation";
import { acceptMintBurnSupplyProof, invalidateConflictingMintBurnSupplyProofs, invalidateMintBurnSupplyProofs, invalidateMintBurnSupplyProofRange, isComplementaryFalseZeroProof, isPersistableMintBurnSupplyProof, persistMintBurnSupplyProof } from "../../lib/mint-burn-supply-proofs";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { withRpcRequestOperation } from "../../lib/rpc-request-observer";
import type { AlchemyLogEntry, AlchemyLogsFetchResult, AlchemyTopicFilter } from "../../lib/alchemy-logs";
import { blockHashesForLogs } from "../../lib/alchemy-logs";
import type { RpcEndpoint } from "../../lib/chain-registry";
import { fetchMintBurnLogs, resolveMintBurnBlockTimestamps, validateMintBurnLogRange } from "../../lib/mint-burn-pipeline/rpc";
import { budgetExhausted, createBudget, decodeUint256AtSlotOrNull } from "../../lib/evm-logs";
import type { MintBurnTxContext } from "../../lib/mint-burn-bridge-classifier";
import { classifyBridgeBurnRows, reconcileReviewedSupplyBurns } from "../../lib/mint-burn-pipeline/classification";
import { parseMintBurnLogs } from "../../lib/mint-burn-pipeline/parse";
import { DECODE_QUARANTINE_REASON, isDurableMintBurnDecodeReceipt, mintBurnSuccessfulScanFrontier, shouldQuarantineDecodeFailure } from "../../lib/mint-burn-pipeline/scan-policy";
import { persistMintBurnRows } from "../../lib/mint-burn-pipeline/persistence";
import { reconcileAtomicRoundtripGroups } from "../../lib/mint-burn-pipeline/roundtrip-detection";
import { mintBurnScanFingerprint, type MintBurnScanCoverage } from "../../lib/mint-burn-pipeline/scan-coverage";
import type {
  MintBurnAffectedHour,
  MintBurnPriceContext,
  MintBurnRow,
} from "../../lib/mint-burn-pipeline/types";
import type {
  MintBurnContractConfig,
  MintBurnEventDef,
  MintBurnTier,
} from "../../lib/mint-burn-contracts";
import { requiresReviewedSupplyBurnProof } from "../../lib/mint-burn-conservation";
import { TronRpcError, type TronJsonRpcReader } from "../../lib/tron-jsonrpc";
import { deriveCursorDecision, type CursorDecision } from "./cursor-decision";
import { mintBurnRetainedHourlyFloor } from "./retained-coverage";

export type { CursorDecision, StagedCursorDecision } from "./cursor-decision";

export interface MintBurnConfigSummary {
  key: string;
  symbol: string;
  chainId: string;
  tier: MintBurnTier;
  attempted: boolean;
  skippedReason: string | null;
  scanFrom: number | null;
  scanTo: number | null;
  advancedTo: number | null;
  maxBlockSeen: number;
  rowsRead: number;
  rowsParsed: number;
  rowsInserted: number;
  rowsIgnored: number;
  rowsDropped: number;
  rowsDroppedDecode: number;
  earliestDecodeFailureBlock: number | null;
  errors: number;
  rowsQuarantinedDecode?: number;
  decodeQuarantines?: Array<{
    blockNumber: number;
    transactionHash: string;
    logIndex: string;
    reason: typeof DECODE_QUARANTINE_REASON;
    attempts: number;
    /** The durable `mint-burn:decode-retry:*` receipt outcome carried to cursor and repair decisions. */
    disposition: "decode-retry-exhausted";
    blockTimestamp: number | null;
  }>;
  supplyProofStatus?: "proven" | "residual" | "unavailable";
  supplyProofReason?: string;
  conservationFailure?: boolean;
  /** Missing required RPC evidence before local deadline/budget attribution. */
  rpcEvidenceIncomplete?: boolean;
  conservationStatus?: MintBurnConservationRecord["status"];
  conservationReason?: string;
  failedEventDefs: string[];
  sourceFailureReason?: string;
  headFailureReason?: string;
  eventCoverage: Array<{
    eventDef: string;
    status: "ok" | "partial" | "fetch-failed" | "budget" | "finality-head-unavailable";
    complete: boolean;
    scannedToBlock: number;
    rowsRead: number;
  }>;
  coverageFrontier: number | null;
  advanceReason:
    | "full-success-events"
    | "full-success-empty"
    | "partial-frontier"
    | "no-safe-frontier"
    | "scan-coverage-unproven"
    /** Cursor-only advance past durable decode receipts; the range stays without scan proof. */
    | "decode-quarantine-advance"
    | null;
  missingTimestampCount: number;
  earliestMissingTimestampBlock: number | null;
  txContextShortfalls: number;
  supplyProofContextShortfalls?: number;
  supplyProofContextRequestsNotStarted?: number;
  bridgeClassificationDeferredRows: number;
  requestBudgetLimit: number;
  requestBudgetUsed: number;
  scanAttempts?: number;
  scanAttemptRanges?: Array<{
    scanTo: number;
    requestBudgetUsed: number;
    reason: MintBurnConfigSummary["advanceReason"];
  }>;
}

export interface MintBurnPrefetchedLogs {
  fromBlock: number;
  scanTo: number;
  byEventLabel: ReadonlyMap<string, AlchemyLogsFetchResult>;
}

export interface SyncMintBurnConfigInput {
  db: D1Database;
  config: MintBurnContractConfig;
  key: string;
  tier: MintBurnTier;
  fromBlock: number;
  scanTo: number;
  chainHead: number;
  rpcEndpoints: readonly RpcEndpoint[];
  endpointHeads?: Map<string, number>;
  signal?: AbortSignal;
  configBudgetLimit: number;
  runTimestamp: number;
  priceContext: MintBurnPriceContext;
  chainTimestampCache: Map<string, number>;
  txContextCache: Map<string, MintBurnTxContext | null>;
  affectedHours: Map<string, MintBurnAffectedHour>;
  deadlineMs?: number;
  conservationBoundary?: ConservationBoundaryEvidence;
  tronReader?: TronJsonRpcReader;
  supplyProofRepair?: boolean;
  /** Historical gap/proof replay: non-mismatch conservation writes only clear a covered mismatch. */
  historicalRepair?: boolean;
  /** Chunk-scoped multi-address prefetched logs valid ONLY for exact (fromBlock, scanTo). */
  prefetchedLogs?: MintBurnPrefetchedLogs;
  /** Keep repair diagnostics visible even if a subsequent D1 operation throws. */
  summary?: MintBurnConfigSummary;
}

export interface SyncMintBurnConfigResult {
  summary: MintBurnConfigSummary;
  apiErrors: number;
  /** Required RPC evidence still missing in this attempt, excluding local/control failures. Not cumulative across retries. */
  rpcEvidenceIncomplete?: boolean;
  effectiveBurns: number;
  bridgeBurns: number;
  reviewBurns: number;
  atomicRoundtripsDetected: number;
  cursorDecision?: CursorDecision;
  newLastBlock: number | null;
  scanCoverage?: MintBurnScanCoverage;
}

const BASE_CONSERVATION_FENCE_REASONS: ReadonlySet<string> = new Set([
  "invalid-rpc-quantity",
  "unsafe-rpc-quantity",
  "invalid-raw-log",
  "inconsistent-log-block-hash",
  "conflicting-duplicate-log",
  "ambiguous-zero-transfer",
  "closing-log-hash-mismatch",
  "boundary-reorg",
]);

const RANGE_PROOF_ONLY_FENCE_REASONS: ReadonlySet<string> = new Set([
  "range-supply-assumptions-inconsistent",
  "removed-log-reorg",
]);

export type MintBurnConservationFenceInput =
  | {
      mode: "conservation-audit";
      status: MintBurnConservationRecord["status"];
      reason?: string;
      parsedCorrespondenceFailed: boolean;
    }
  | {
      mode: "range-supply-proof";
      reason?: string;
      parsedCorrespondenceFailed: boolean;
      conflictReason?: string;
    };

/**
 * Evaluate whether conservation or conditional range-supply-proof evidence
 * must hard-fence canonical row writes and cursor advancement. Shares the base
 * raw-evidence failure predicates across both modes while keeping law-specific
 * predicates explicit.
 */
export function evaluateMintBurnConservationFence(input: MintBurnConservationFenceInput): boolean {
  if (input.parsedCorrespondenceFailed) return true;
  if (input.reason != null && BASE_CONSERVATION_FENCE_REASONS.has(input.reason)) return true;
  if (input.mode === "range-supply-proof") {
    return input.conflictReason != null
      || (input.reason != null && RANGE_PROOF_ONLY_FENCE_REASONS.has(input.reason));
  }
  return input.status === "mismatch";
}

export function hasTerminalMintBurnRpcFailure(outcome: Pick<SyncMintBurnConfigResult,
  "rpcEvidenceIncomplete" | "cursorDecision" | "newLastBlock" | "scanCoverage"> & { summary: Pick<MintBurnConfigSummary, "advanceReason"> }): boolean {
  const decision = deriveCursorDecision(outcome);
  return outcome.rpcEvidenceIncomplete === true
    && decision.kind === "hold"
    && outcome.summary.advanceReason !== "full-success-events"
    && outcome.summary.advanceReason !== "full-success-empty";
}

const NON_RPC_LOG_STOP_REASONS: ReadonlySet<string> = new Set([
  "subrequest-budget-exhausted",
  "split-call-cap",
  "rpc-request-not-started",
  "log-history-unavailable",
  "invalid-log-span",
  "provider-head-lag",
  "runtime-budget",
]);

export function logRpcEvidenceIncomplete(result: Awaited<ReturnType<typeof fetchMintBurnLogs>>): boolean {
  return result == null || (!result.complete && !NON_RPC_LOG_STOP_REASONS.has(result.failureReason ?? ""));
}

export function createMintBurnConfigSummary(
  config: MintBurnContractConfig,
  key: string,
  tier: MintBurnTier,
  options: {
    attempted?: boolean;
    scanFrom?: number | null;
    scanTo?: number | null;
    requestBudgetLimit?: number;
  } = {},
): MintBurnConfigSummary {
  const conservation = getMintBurnConservationEligibility(config);
  return {
    key,
    symbol: config.symbol,
    chainId: config.chain.chainId,
    tier,
    attempted: options.attempted ?? false,
    skippedReason: null,
    scanFrom: options.scanFrom ?? null,
    scanTo: options.scanTo ?? null,
    advancedTo: null,
    maxBlockSeen: 0,
    rowsRead: 0,
    rowsParsed: 0,
    rowsInserted: 0,
    rowsIgnored: 0,
    rowsDropped: 0,
    rowsDroppedDecode: 0,
    earliestDecodeFailureBlock: null,
    rowsQuarantinedDecode: 0,
    decodeQuarantines: [],
    errors: 0,
    failedEventDefs: [],
    eventCoverage: [],
    coverageFrontier: null,
    advanceReason: null,
    missingTimestampCount: 0,
    earliestMissingTimestampBlock: null,
    txContextShortfalls: 0,
    bridgeClassificationDeferredRows: 0,
    requestBudgetLimit: options.requestBudgetLimit ?? 0,
    requestBudgetUsed: 0,
    ...(!conservation.supported ? { conservationStatus: "unsupported", conservationReason: conservation.reason } : {}),
  };
}

export function eventDefLabel(eventDef: MintBurnEventDef): string {
  return `${eventDef.signature}:${eventDef.direction}`;
}

function minOrNull(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((min, value) => Math.min(min, value), values[0]);
}

function timestampRequiredBlockForLog(
  config: MintBurnContractConfig,
  eventDef: MintBurnEventDef,
  log: AlchemyLogEntry,
): number | null {
  const slot = eventDef.amountEncoding === "nth-data-uint256" ? (eventDef.dataSlot ?? 0) : 0;
  const amount = decodeUint256AtSlotOrNull(log.data, slot, config.decimals);
  // An undecodable log still needs its header: a durable decode receipt names its block hour.
  if (amount != null && amount <= 0) return null;

  const blockNum = parseInt(log.blockNumber, 16);
  const logIndex = parseInt(log.logIndex, 16);
  if (!Number.isFinite(blockNum) || !Number.isFinite(logIndex)) return null;
  return blockNum;
}

/**
 * Topic filters for one event def's eth_getLogs call. Shared by the config scan and the
 * conservation admission CLI so both build identical production filters.
 */
export function eventDefTopicFilters(eventDef: { topicHash: string; filterTopic?: { index: number; value: string } }): AlchemyTopicFilter[] {
  const topics: AlchemyTopicFilter[] = [{ index: 0, value: eventDef.topicHash }];
  if (eventDef.filterTopic) {
    topics.push({ index: eventDef.filterTopic.index, value: eventDef.filterTopic.value });
  }
  return topics;
}

export async function syncMintBurnConfig(input: SyncMintBurnConfigInput): Promise<SyncMintBurnConfigResult> {
  const {
    db,
    config,
    key,
    tier,
    fromBlock,
    chainHead,
    rpcEndpoints,
    endpointHeads,
    signal,
    configBudgetLimit,
    runTimestamp,
    priceContext,
    chainTimestampCache,
    txContextCache,
    affectedHours,
    deadlineMs,
  } = input;
  const scanTo = Math.min(input.scanTo, chainHead);
  const configBudget = createBudget(configBudgetLimit);
  const tronReader = input.tronReader?.withBudget(configBudget, deadlineMs);
  const summary = Object.assign(input.summary ?? {}, createMintBurnConfigSummary(config, key, tier, {
    attempted: true,
    scanFrom: fromBlock,
    scanTo,
    requestBudgetLimit: configBudget.limit,
  }));
  const requiresSupplyProof = requiresReviewedSupplyBurnProof(config);
  if (requiresSupplyProof) await invalidateMintBurnSupplyProofs(db, key, mintBurnConservationFingerprint(config), { signal });

  let apiErrors = 0;
  let rpcEvidenceIncomplete = false;
  let effectiveBurns = 0;
  let bridgeBurns = 0;
  let reviewBurns = 0;

  const allConfigLogs: Array<{ eventDef: MintBurnEventDef; logs: AlchemyLogEntry[] }> = [];
  const exactPrefetch = input.prefetchedLogs != null
    && input.prefetchedLogs.fromBlock === fromBlock
    && input.prefetchedLogs.scanTo === scanTo
    ? input.prefetchedLogs.byEventLabel
    : undefined;
  for (const eventDef of config.events) {
    const label = eventDefLabel(eventDef);
    const topics = eventDefTopicFilters(eventDef);
    const prefetched = exactPrefetch?.get(label);

    let fetched: AlchemyLogsFetchResult | null;
    if (prefetched?.complete === true) {
      // Copy prefetched log array so in-place decode-quarantine splicing cannot alias across configs,
      // and re-validate against this config's cross-direction priorLogs.
      fetched = validateMintBurnLogRange(
        { ...prefetched, logs: prefetched.logs.slice() },
        config.contractAddress,
        topics,
        fromBlock,
        scanTo,
        allConfigLogs.flatMap(({ logs }) => logs),
      );
    } else {
      if (budgetExhausted(configBudget)) {
        summary.failedEventDefs.push(`${label}:budget`);
        summary.eventCoverage.push({
          eventDef: label,
          status: "budget",
          complete: false,
          scannedToBlock: fromBlock - 1,
          rowsRead: 0,
        });
        continue;
      }

      fetched = await withRpcRequestOperation(key, `logs:${label}`, () => fetchMintBurnLogs(
        rpcEndpoints,
        config.contractAddress,
        topics,
        fromBlock,
        scanTo,
        configBudget,
        signal,
        { deadlineMs, endpointHeads, tronReader, priorLogs: allConfigLogs.flatMap(({ logs }) => logs) },
      ), logRpcEvidenceIncomplete);
    }

    if (!fetched) {
      rpcEvidenceIncomplete = true;
      apiErrors++;
      summary.errors++;
      summary.failedEventDefs.push(`${label}:fetch-failed`);
      summary.eventCoverage.push({
        eventDef: label,
        status: "fetch-failed",
        complete: false,
        scannedToBlock: fromBlock - 1,
        rowsRead: 0,
      });
      continue;
    }

    summary.rowsRead += fetched.logs.length;
    summary.eventCoverage.push({
      eventDef: label,
      status: fetched.complete ? "ok" : "partial",
      complete: fetched.complete,
      scannedToBlock: fetched.scannedToBlock,
      rowsRead: fetched.logs.length,
    });

    if (!fetched.complete) {
      rpcEvidenceIncomplete ||= logRpcEvidenceIncomplete(fetched);
      apiErrors++;
      summary.errors++;
      if (fetched.failureReason) summary.sourceFailureReason = fetched.failureReason;
      summary.failedEventDefs.push(`${label}:partial-coverage`);
    }

    if (fetched.logs.length > 0) {
      allConfigLogs.push({ eventDef, logs: fetched.logs });
    }
  }

  // Sidecar conservation-only events (reviewed alternative laws): fetched in the same scan with
  // the same fetcher and completeness semantics, but never parsed into rows and never counted as
  // public flow. Incomplete coverage only downgrades the audit to unavailable.
  const conservationLogs: ConservationLogBatch[] = [];
  let conservationCoverageComplete = true;
  for (const eventDef of conservationOnlyEventDefsFor(config)) {
    const label = `conservation:${eventDef.signature}`;
    if (budgetExhausted(configBudget)) {
      conservationCoverageComplete = false;
      summary.failedEventDefs.push(`${label}:budget`);
      continue;
    }
    const fetched = await fetchMintBurnLogs(
      rpcEndpoints,
      eventDef.emitter ?? config.contractAddress,
      eventDefTopicFilters(eventDef),
      fromBlock,
      scanTo,
      configBudget,
      signal,
      { deadlineMs, endpointHeads, tronReader },
    );
    if (!fetched) {
      conservationCoverageComplete = false;
      summary.failedEventDefs.push(`${label}:fetch-failed`);
      continue;
    }
    if (!fetched.complete) {
      conservationCoverageComplete = false;
      summary.failedEventDefs.push(`${label}:partial-coverage`);
    }
    if (fetched.logs.length > 0) {
      conservationLogs.push({ eventDef, logs: fetched.logs });
    }
  }
  // Sort ascending so fromBlock and the earliest event blocks resolve first:
  // when timestamp lookups exhaust the per-config budget, earliestMissingTimestampBlock
  // stays above fromBlock and retry prefixes can still certify a partial frontier.
  const timestampRequiredBlocks = [
    ...new Set(allConfigLogs.flatMap(({ eventDef, logs }) =>
      logs
        .map((log) => timestampRequiredBlockForLog(config, eventDef, log))
        .filter((block): block is number => block != null),
    ).concat(requiresSupplyProof ? [fromBlock, scanTo] : [])),
  ].sort((a, b) => a - b);
  const blockTimestamps = timestampRequiredBlocks.length > 0
    ? await withRpcRequestOperation(key, "event-timestamps", () => resolveMintBurnBlockTimestamps(rpcEndpoints, timestampRequiredBlocks, configBudget, {
        signal,
        localCache: chainTimestampCache,
        blockHashes: blockHashesForLogs(allConfigLogs.flatMap(({ logs }) => logs)),
        deadlineMs,
        tronReader,
        persistentCache: {
          db,
          chainId: config.chain.chainId,
        },
      }), (resolved) => timestampRequiredBlocks.some((block) => !resolved.has(block)))
    : new Map<number, number>();

  const missingTimestampBlocks = timestampRequiredBlocks
    .filter((blockNum) => !blockTimestamps.has(blockNum))
    .sort((a, b) => a - b);
  summary.missingTimestampCount = missingTimestampBlocks.length;
  summary.earliestMissingTimestampBlock = missingTimestampBlocks[0] ?? null;

  if (missingTimestampBlocks.length > 0) {
    rpcEvidenceIncomplete = true;
    apiErrors++;
    summary.errors++;
    summary.failedEventDefs.push(`timestamps:${missingTimestampBlocks.length}`);
    logWorkerEventArgs("handler", "warn",
      `[sync-mint-burn] ${config.symbol} on ${config.chain.chainName}: ` +
      `${missingTimestampBlocks.length}/${timestampRequiredBlocks.length} candidate blocks missing timestamps`,
    );
  }

  const allParsedRows: MintBurnRow[] = [];
  let rowsDroppedMalformed = 0;
  for (const { eventDef, logs } of allConfigLogs) {
    const parseableLogs: AlchemyLogEntry[] = [];
    for (const log of logs) {
      const slot = eventDef.amountEncoding === "nth-data-uint256" ? (eventDef.dataSlot ?? 0) : 0;
      if (decodeUint256AtSlotOrNull(log.data, slot, config.decimals) != null) {
        parseableLogs.push(log);
        continue;
      }

      const blockNumber = parseInt(log.blockNumber, 16);
      const blockTimestamp = blockTimestamps.get(blockNumber) ?? null;
      const retry = await shouldQuarantineDecodeFailure(db, key, log, runTimestamp, blockTimestamp);
      if (!retry.quarantined) {
        parseableLogs.push(log);
        continue;
      }

      summary.rowsDroppedDecode++;
      summary.rowsQuarantinedDecode = (summary.rowsQuarantinedDecode ?? 0) + 1;
      summary.decodeQuarantines?.push({
        blockNumber,
        transactionHash: log.transactionHash,
        logIndex: log.logIndex,
        reason: DECODE_QUARANTINE_REASON,
        attempts: retry.attempts,
        disposition: "decode-retry-exhausted",
        blockTimestamp,
      });
      logWorkerEventArgs("handler", "warn",
        `[sync-mint-burn] ${config.symbol} on ${config.chain.chainName}: quarantined undecodable log ` +
        `${log.transactionHash}:${log.logIndex} after ${retry.attempts} attempts (${DECODE_QUARANTINE_REASON})`,
      );
    }
    if (parseableLogs.length !== logs.length) {
      logs.splice(0, logs.length, ...parseableLogs);
    }

    const parsed = parseMintBurnLogs(config, eventDef, parseableLogs, blockTimestamps, priceContext);

    summary.rowsDropped += parsed.dropped;
    rowsDroppedMalformed += parsed.droppedMalformed;
    summary.rowsDroppedDecode += parsed.droppedDecode;
    if (parsed.earliestDecodeFailureBlock != null) {
      summary.earliestDecodeFailureBlock = summary.earliestDecodeFailureBlock == null
        ? parsed.earliestDecodeFailureBlock
        : Math.min(summary.earliestDecodeFailureBlock, parsed.earliestDecodeFailureBlock);
    }
    if (parsed.droppedDecode > 0) {
      logWorkerEventArgs("handler", "warn",
        `[sync-mint-burn] ${config.symbol} on ${config.chain.chainName}: ` +
        `dropped ${parsed.droppedDecode} ${eventDefLabel(eventDef)} log(s) with truncated amount data`,
      );
      apiErrors++;
      summary.errors++;
      summary.failedEventDefs.push(`${eventDefLabel(eventDef)}:amount-decode`);
    }
    summary.rowsParsed += parsed.rows.length;

    allParsedRows.push(...parsed.rows);
  }

  const fullEventCoverage =
    summary.eventCoverage.length === config.events.length &&
    summary.eventCoverage.every((coverage) => coverage.complete && coverage.scannedToBlock >= scanTo) &&
    summary.rowsDroppedDecode === (summary.rowsQuarantinedDecode ?? 0) &&
    // Every positive raw event belongs in accounting, regardless of display size.
    // A log dropped for a malformed event identity is an
    // observed event that no row carries, so the range is not exhaustively covered.
    rowsDroppedMalformed === 0;
  let conservationFence = false;
  let readbackDeadline = false;
  let parsedCorrespondenceResult: boolean | null = null;
  const checkParsedCorrespondenceFailed = (): boolean => {
    if (parsedCorrespondenceResult != null) return parsedCorrespondenceResult;
    if (!fullEventCoverage || summary.missingTimestampCount !== 0) {
      parsedCorrespondenceResult = false;
      return false;
    }
    try {
      // The threshold is presentation-only; correspondence must cover every positive raw event.
      validateMintBurnParsedConservation({ ...config, dustThreshold: 0 }, allConfigLogs, fromBlock, scanTo, allParsedRows);
      parsedCorrespondenceResult = false;
    } catch {
      parsedCorrespondenceResult = true;
    }
    return parsedCorrespondenceResult;
  };
  const rangeParsedMismatch = requiresSupplyProof ? checkParsedCorrespondenceFailed() : false;
  let rangeSupplyProof = requiresSupplyProof ? completeMintBurnRangeSupplyProof({
    config, logs: allConfigLogs, conservationLogs, fromBlock, toBlock: scanTo, checkedAt: runTimestamp,
    complete: fullEventCoverage && conservationCoverageComplete && summary.rowsDroppedDecode === 0
      && summary.missingTimestampCount === 0 && !rangeParsedMismatch,
    boundary: input.conservationBoundary,
  }) : null;
  if (rangeSupplyProof) {
    summary.supplyProofStatus = rangeSupplyProof.status;
    summary.supplyProofReason = rangeParsedMismatch ? "parsed-raw-event-correspondence-failed" : rangeSupplyProof.reason;
    const conflicts = await invalidateConflictingMintBurnSupplyProofs(db, rangeSupplyProof, { signal });
    conservationFence = evaluateMintBurnConservationFence({
      mode: "range-supply-proof",
      reason: rangeSupplyProof.reason,
      parsedCorrespondenceFailed: rangeParsedMismatch,
      conflictReason: conflicts.reason,
    });
    summary.supplyProofStatus = conflicts.reason ? "unavailable" : rangeSupplyProof.status;
    summary.supplyProofReason = conflicts.reason ?? (rangeParsedMismatch ? "parsed-raw-event-correspondence-failed" : rangeSupplyProof.reason);
    if (conservationFence) {
      summary.errors++;
      summary.failedEventDefs.push(`range-proof:${summary.supplyProofReason}`);
    }
    if (["boundary-reorg", "closing-log-hash-mismatch", "removed-log-reorg"].includes(rangeSupplyProof.reason ?? "")) {
      await invalidateMintBurnSupplyProofRange(db, key, Math.max(1, fromBlock - 1), Number.MAX_SAFE_INTEGER,
        rangeSupplyProof.reason!, runTimestamp, { signal });
    }
    await persistMintBurnSupplyProof(db, rangeSupplyProof, { signal });
  }

  const burnCounts = await withRpcRequestOperation(key, "transaction-context", () => classifyBridgeBurnRows(
    allParsedRows,
    config,
    rpcEndpoints,
    configBudget,
    txContextCache,
    signal,
    {
      deadlineMs,
      ...(rangeSupplyProof?.status === "proven" ? { rangeSupplyProof } : {}),
      ...(config.chain.type === "evm" ? { scannedLogs: allConfigLogs.flatMap(({ logs }) => logs) } : {}),
    },
  ), (result) => result.txContextShortfalls > (result.txContextRequestsNotStarted ?? 0));
  if (burnCounts.supplyProofContextShortfalls) {
    summary.supplyProofContextShortfalls = burnCounts.supplyProofContextShortfalls;
  }
  if (burnCounts.supplyProofContextRequestsNotStarted) {
    summary.supplyProofContextRequestsNotStarted = burnCounts.supplyProofContextRequestsNotStarted;
  }
  if (
    rangeSupplyProof?.status === "residual"
    && rangeSupplyProof.reason === "false-zero-transfer-residual"
    && !conservationFence
    && burnCounts.txContextShortfalls === 0
    && (burnCounts.supplyProofContextShortfalls ?? 0) === 0
  ) {
    const complementary = completeMintBurnComplementaryFalseZeroProof(rangeSupplyProof, allParsedRows);
    if (complementary !== rangeSupplyProof) {
      rangeSupplyProof = complementary;
      summary.supplyProofStatus = rangeSupplyProof.status;
      summary.supplyProofReason = rangeSupplyProof.reason;
      if (evaluateMintBurnConservationFence({
        mode: "range-supply-proof",
        reason: rangeSupplyProof.reason,
        parsedCorrespondenceFailed: false,
      })) {
        conservationFence = true;
        summary.errors++;
        summary.failedEventDefs.push(`range-proof:${rangeSupplyProof.reason}`);
      } else if (isComplementaryFalseZeroProof(rangeSupplyProof)) {
        const conflicts = await invalidateConflictingMintBurnSupplyProofs(db, rangeSupplyProof, { signal });
        if (conflicts.reason != null) {
          conservationFence = true;
          summary.supplyProofStatus = "unavailable";
          summary.supplyProofReason = conflicts.reason;
          summary.errors++;
          summary.failedEventDefs.push(`range-proof:${conflicts.reason}`);
        } else {
          await persistMintBurnSupplyProof(db, rangeSupplyProof, { signal });
        }
      }
    }
  }
  if (rangeSupplyProof) applyMintBurnRangeSupplyProof(allParsedRows, rangeSupplyProof);
  summary.txContextShortfalls = burnCounts.txContextShortfalls;
  const deferredTxHashSet = new Set(burnCounts.deferredTxHashes);
  const deferredRows = deferredTxHashSet.size > 0
    ? allParsedRows.filter((row) => deferredTxHashSet.has(row.tx_hash))
    : [];
  if (burnCounts.txContextShortfalls > 0) {
    rpcEvidenceIncomplete ||= burnCounts.txContextShortfalls > (burnCounts.txContextRequestsNotStarted ?? 0);
    apiErrors++;
    summary.errors++;
    summary.failedEventDefs.push(`tx-context:${burnCounts.txContextShortfalls}`);
    if (burnCounts.txContextRequestsNotStarted) {
      summary.failedEventDefs.push(`tx-context-request-not-started:${burnCounts.txContextRequestsNotStarted}`);
    }
    summary.bridgeClassificationDeferredRows = deferredRows.length;
  }
  summary.rpcEvidenceIncomplete = rpcEvidenceIncomplete;
  effectiveBurns += burnCounts.effectiveBurns;
  bridgeBurns += burnCounts.bridgeBurns;
  reviewBurns += burnCounts.reviewBurns;

  const persistableRows = deferredTxHashSet.size > 0
    ? allParsedRows.filter((row) => !deferredTxHashSet.has(row.tx_hash))
    : allParsedRows;

  for (const row of persistableRows) {
    if (row.block_number >= fromBlock && row.block_number <= scanTo) {
      summary.maxBlockSeen = Math.max(summary.maxBlockSeen, row.block_number);
    }
  }
  let conservationAudit: MintBurnConservationRecord | null = null;
  if (getMintBurnConservationEligibility(config).supported) {
    const audit = completeMintBurnConservationAudit({
      config, logs: allConfigLogs, conservationLogs, fromBlock, toBlock: scanTo, checkedAt: Math.floor(Date.now() / 1000),
      // A quarantined raw log is absent from this evidence set while boundary
      // supply still reflects it, so the audit cannot claim an arithmetic verdict.
      complete: fullEventCoverage && conservationCoverageComplete && summary.rowsDroppedDecode === 0,
      boundary: input.conservationBoundary,
    });
    const parsedCorrespondenceFailed = checkParsedCorrespondenceFailed();
    if (parsedCorrespondenceFailed) {
      if (audit.status !== "mismatch") audit.status = "unavailable";
      audit.reason = "parsed-raw-event-correspondence-failed";
    }
    conservationFence ||= evaluateMintBurnConservationFence({
      mode: "conservation-audit",
      status: audit.status,
      reason: audit.reason,
      parsedCorrespondenceFailed,
    });
    if (audit.status === "ok" && (summary.missingTimestampCount > 0 || summary.txContextShortfalls > 0)) {
      audit.status = "unavailable";
      audit.reason = "incomplete-event-persistence-context";
    }
    conservationAudit = audit;
    summary.conservationStatus = audit.status;
    summary.conservationReason = audit.reason;
    summary.conservationFailure = conservationFence;
    if (conservationFence) {
      summary.errors++;
      summary.failedEventDefs.push(`conservation:${audit.reason ?? audit.status}`);
    }
    // Publish a verified discrepancy even if the subsequent row write fails.
    if (audit.status === "mismatch") await persistMintBurnConservation(db, audit, signal);
  }
  const persistNonMismatchConservation = (record: MintBurnConservationRecord) =>
    input.historicalRepair
      ? persistMintBurnConservation(db, record, signal, { onlyClearCoveredMismatch: true })
      : persistMintBurnConservation(db, record, signal);
  let persistResult;
  try {
    // Conservation write barrier: a fenced audit (verified supply mismatch or unreliable
    // raw evidence) must not reach the canonical event table. The fence also holds the
    // cursor, so a clean retry re-covers this range; rows written now could outlive the
    // fence because the retry's persisted-row readback only verifies the rows that the
    // retry itself returned.
    persistResult = await persistMintBurnRows(db, conservationFence ? [] : persistableRows, affectedHours, {
      signal,
      knownCompleteConfigKey: fullEventCoverage && summary.rowsDroppedDecode === 0
        && summary.missingTimestampCount === 0 && summary.txContextShortfalls === 0 ? key : undefined,
    });
  } catch (error) {
    if (conservationAudit && conservationAudit.status !== "mismatch") {
      await persistNonMismatchConservation({ ...conservationAudit, status: "unavailable", reason: "event-row-write-failed" });
    }
    throw error;
  }
  if (rangeSupplyProof && isPersistableMintBurnSupplyProof(rangeSupplyProof) && !conservationFence) {
    const correspondence = await verifyPersistedMintBurnConservation(db, persistableRows, signal, deadlineMs);
    const accepted = correspondence === "ok" && await acceptMintBurnSupplyProof(db, rangeSupplyProof, persistableRows, { signal });
    if (!accepted) {
      readbackDeadline = correspondence === "deadline";
      conservationFence = !readbackDeadline;
      summary.supplyProofStatus = "unavailable";
      summary.supplyProofReason = correspondence === "deadline" ? "persisted-event-readback-deadline" : "range-proof-acceptance-failed";
      summary.errors++;
      summary.failedEventDefs.push(`range-proof:${summary.supplyProofReason}`);
    } else {
      const roundtrips = await reconcileAtomicRoundtripGroups(db, persistableRows, {
        signal,
        knownCompleteConfigKey: fullEventCoverage && summary.rowsDroppedDecode === 0
          && summary.missingTimestampCount === 0 && summary.txContextShortfalls === 0 ? key : undefined,
      });
      for (const [hourKey, hour] of roundtrips.affectedHours) affectedHours.set(hourKey, hour);
      persistResult.roundtripsDetected += roundtrips.toRoundtrip;
    }
  }
  if (conservationAudit?.status === "ok") {
    let correspondence;
    try {
      correspondence = await verifyPersistedMintBurnConservation(db, persistableRows, signal, deadlineMs);
    } catch (error) {
      await persistNonMismatchConservation({ ...conservationAudit, status: "unavailable", reason: "persisted-event-readback-failed" });
      throw error;
    }
    if (correspondence !== "ok") {
      conservationAudit.status = "unavailable";
      conservationAudit.reason = correspondence === "mismatch"
        ? "persisted-event-correspondence-failed" : "persisted-event-readback-deadline";
      conservationFence ||= correspondence === "mismatch";
      summary.conservationStatus = conservationAudit.status;
      summary.conservationReason = conservationAudit.reason;
      if (conservationFence) {
        summary.errors++;
        summary.failedEventDefs.push(`conservation:${conservationAudit.reason}`);
      }
    }
  }
  if (conservationAudit && conservationAudit.status !== "mismatch") {
    const write = await persistNonMismatchConservation(conservationAudit);
    if (!write.written) {
      // The guarded upsert rejected this record; publish the durable verdict,
      // not the unaccepted attempt. A stored mismatch this pass does not cover
      // fences the cursor so the whole failing range is retried (R2, R4).
      const stored = (await readMintBurnConservationRecords(db, [config])).get(conservationAudit.key) as
        | { status?: unknown; configFingerprint?: unknown }
        | undefined;
      if (stored?.status === "mismatch" && stored.configFingerprint === conservationAudit.configFingerprint) {
        conservationFence = true;
        if (conservationAudit.status === "ok") {
          summary.conservationStatus = "mismatch";
          summary.conservationReason = "unresolved-stored-mismatch";
        }
        summary.errors++;
        summary.failedEventDefs.push(`conservation:${summary.conservationReason ?? "write-skipped"}`);
      }
    }
  }
  summary.rowsInserted += persistResult.inserted;
  summary.rowsIgnored += persistResult.ignored;

  const eventCoverageFrontier = minOrNull(
    summary.eventCoverage.map((coverage) => coverage.scannedToBlock),
  );
  const timestampCoverageFrontier = summary.earliestMissingTimestampBlock != null
    ? summary.earliestMissingTimestampBlock - 1
    : null;
  const txContextCoverageFrontier = deferredRows.length > 0
    ? Math.min(...deferredRows.map((row) => row.block_number)) - 1
    : null;
  const decodeCoverageFrontier = summary.earliestDecodeFailureBlock != null
    ? summary.earliestDecodeFailureBlock - 1
    : null;
  const partialCoverageFrontier = minOrNull(
    [eventCoverageFrontier, timestampCoverageFrontier, txContextCoverageFrontier, decodeCoverageFrontier]
      .filter((value): value is number => value != null),
  );
  summary.coverageFrontier = partialCoverageFrontier;

  let candidateLastBlock: number | null = null;
  let fullSuccessReason: "full-success-events" | "full-success-empty" | null = null;
  if (
    fullEventCoverage &&
    summary.missingTimestampCount === 0 &&
    summary.txContextShortfalls === 0
  ) {
    candidateLastBlock = mintBurnSuccessfulScanFrontier(fromBlock, scanTo, chainHead);
    // The range was bounded to admitted finality before any log/state read.
    // Complete quiet and eventful ranges therefore share one scan frontier.
    fullSuccessReason = summary.maxBlockSeen > 0 ? "full-success-events" : "full-success-empty";
  } else if (partialCoverageFrontier != null && partialCoverageFrontier >= fromBlock) {
    candidateLastBlock = partialCoverageFrontier;
  }

  summary.conservationFailure = conservationFence;
  if (conservationFence || readbackDeadline) {
    candidateLastBlock = null;
  }

  let scanCoverage: MintBurnScanCoverage | undefined;
  if (candidateLastBlock === scanTo && fullEventCoverage && config.events.length > 0
    && summary.rowsDroppedDecode === 0 && summary.missingTimestampCount === 0
    && summary.txContextShortfalls === 0 && !conservationFence) {
    // Quiet scans need boundary headers too; neither event age nor the cursor is proof.
    // These are the same strictly validated header reads used for event timestamps.
    const boundaries = [...new Set([fromBlock, scanTo])];
    const missingBoundaries = boundaries.filter((block) => !blockTimestamps.has(block));
    const resolved = missingBoundaries.length > 0
      ? await withRpcRequestOperation(key, "scan-boundaries", () => resolveMintBurnBlockTimestamps(rpcEndpoints, missingBoundaries, configBudget, {
          signal, localCache: chainTimestampCache, deadlineMs, tronReader,
        }), (resolved) => missingBoundaries.some((block) => !resolved.has(block)))
      : blockTimestamps;
    const fromTimestamp = blockTimestamps.get(fromBlock) ?? resolved.get(fromBlock);
    const toTimestamp = blockTimestamps.get(scanTo) ?? resolved.get(scanTo);
    if (fromTimestamp == null || toTimestamp == null) rpcEvidenceIncomplete = true;
    if (fromTimestamp != null && toTimestamp != null && Number.isSafeInteger(fromTimestamp)
      && Number.isSafeInteger(toTimestamp) && fromTimestamp > 0
      && toTimestamp >= fromTimestamp && toTimestamp <= runTimestamp) {
      scanCoverage = {
        configKey: key, configFingerprint: mintBurnScanFingerprint(config), chainId: config.chain.chainId,
        fromBlock, toBlock: scanTo, fromTimestamp, toTimestamp, finalizedBlock: chainHead, acceptedAt: runTimestamp,
        materializedStablecoinId: config.stablecoinId,
      };
    }
  }
  if (tronReader) {
    try {
      await withRpcRequestOperation(key, "tron-solid-head", () => tronReader.getSolidHead(), () => false);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      summary.headFailureReason = error instanceof TronRpcError ? error.reason : "tron-rpc-read-failed";
      summary.sourceFailureReason ??= summary.headFailureReason;
      summary.errors++;
      apiErrors++;
      scanCoverage = undefined;
    }
  }
  // Event/topic success alone is not durable scan proof. Hold the frontier on
  // missing headers, unreceipted decode failures or partial results so the next run retries.
  // A range whose only shortfall is durably receipted decode quarantine advances the cursor
  // without proof: scan coverage, conservation and writer-epoch hours stay uncertified.
  const quarantines = summary.decodeQuarantines ?? [];
  const receiptAdvance = candidateLastBlock === scanTo && scanCoverage == null && fullEventCoverage
    && config.events.length > 0 && quarantines.length > 0 && quarantines.every(isDurableMintBurnDecodeReceipt)
    && summary.rowsDroppedDecode === quarantines.length && summary.missingTimestampCount === 0
    && summary.txContextShortfalls === 0 && !conservationFence && summary.headFailureReason == null;

  let cursorDecision: CursorDecision;
  if (candidateLastBlock != null && scanCoverage?.toBlock === candidateLastBlock) {
    cursorDecision = { kind: "certified-range", toBlock: candidateLastBlock, scanCoverage };
    summary.advancedTo = candidateLastBlock;
    summary.advanceReason = fullSuccessReason ?? "partial-frontier";
  } else if (receiptAdvance) {
    cursorDecision = { kind: "durable-quarantine", toBlock: scanTo };
    summary.advancedTo = scanTo;
    summary.advanceReason = "decode-quarantine-advance";
  } else {
    const holdReason = candidateLastBlock == null ? "no-safe-frontier" : "scan-coverage-unproven";
    cursorDecision = { kind: "hold", reason: holdReason };
    summary.advancedTo = null;
    summary.advanceReason = holdReason;
  }

  // Maintenance consumes the same budget but cannot establish a failed scan's provider cause.
  summary.rpcEvidenceIncomplete = rpcEvidenceIncomplete;
  rpcEvidenceIncomplete &&= !conservationFence && !budgetExhausted(configBudget)
    && (deadlineMs == null || Date.now() < deadlineMs);
  if (!input.supplyProofRepair && rangeSupplyProof?.status !== "proven") await reconcileReviewedSupplyBurns(db, config, rpcEndpoints, configBudget, txContextCache,
    mintBurnRetainedHourlyFloor(runTimestamp), signal, { deadlineMs });
  summary.requestBudgetUsed = configBudget.count;

  return {
    summary,
    apiErrors,
    rpcEvidenceIncomplete,
    effectiveBurns,
    bridgeBurns,
    reviewBurns,
    atomicRoundtripsDetected: persistResult.roundtripsDetected,
    cursorDecision,
    newLastBlock: cursorDecision.kind === "hold" ? null : cursorDecision.toBlock,
    ...(cursorDecision.kind === "certified-range" ? { scanCoverage: cursorDecision.scanCoverage } : {}),
  };
}
