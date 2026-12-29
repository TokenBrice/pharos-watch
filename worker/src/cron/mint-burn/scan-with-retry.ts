import { throwIfAborted } from "../../lib/abort";
import { withRpcRequestScope } from "../../lib/rpc-request-observer";
import { conservationOnlyEventDefsFor, fetchConservationBoundaries, needsMintBurnConservationBoundaries } from "../../lib/mint-burn-conservation";
import { deriveCursorDecision } from "./cursor-decision";
import { eventDefLabel, syncMintBurnConfig, type SyncMintBurnConfigInput, type SyncMintBurnConfigResult } from "./sync-config";
import { TRON_RPC_MAX_BLOCK_SPAN } from "@shared/lib/tron-jsonrpc";
import { isDurableMintBurnDecodeReceipt } from "../../lib/mint-burn-pipeline/scan-policy";

export const MINT_BURN_MAX_SCAN_ATTEMPTS = 4;
// Header, pinned supply/state, then header recheck: three healthy batch requests.
export const MINT_BURN_RETRY_BOUNDARY_REQUESTS = 3;

/**
 * Fund logs plus event timestamps and proof headers, even with cold caches.
 * `prefetchedEventCount` discounts ONLY attempt-0 standard config events already
 * proven at the exact prefetched range; conservation-only sidecar events stay charged.
 */
export function mintBurnScanRequestFloor(input: Pick<SyncMintBurnConfigInput,
  "config" | "fromBlock" | "scanTo" | "rpcEndpoints" | "endpointHeads"> & { prefetchedEventCount?: number }): number {
  const preferred = input.rpcEndpoints[0];
  const pages = input.config.chain.chainId === "tron"
    ? Math.ceil((input.scanTo - input.fromBlock + 1) / TRON_RPC_MAX_BLOCK_SPAN)
    : preferred?.operator === "dwellir" && preferred.maxLogBlockSpan
    ? Math.ceil((input.scanTo - input.fromBlock + 1) / preferred.maxLogBlockSpan) : 1;
  const discounted = Math.max(0, Math.min(input.config.events.length, Math.floor(input.prefetchedEventCount ?? 0)));
  const unprefetchedEvents = input.config.events.length - discounted;
  const logEventsToFetch = unprefetchedEvents + conservationOnlyEventDefsFor(input.config).length;
  const headRequest = logEventsToFetch > 0 && input.rpcEndpoints.length > 1 && preferred && !input.endpointHeads?.has(preferred.url) ? 1 : 0;
  return pages * logEventsToFetch + headRequest + 2;
}

/** A failed large scan never licenses a cursor skip. Re-run successively smaller
 * prefixes through the complete parser/persistence/proof path instead. Reserve
 * request capacity for retries so a budget-limited first attempt can make progress.
 */
export async function syncMintBurnConfigWithRetries(input: SyncMintBurnConfigInput): Promise<SyncMintBurnConfigResult> {
  let scanTo = Math.min(input.scanTo, input.chainHead);
  let used = 0;
  const boundaryRequests = needsMintBurnConservationBoundaries(input.config) ? MINT_BURN_RETRY_BOUNDARY_REQUESTS : 0;
  const attempts: NonNullable<SyncMintBurnConfigResult["summary"]["scanAttemptRanges"]> = [];
  const totals = { rowsRead: 0, rowsParsed: 0, rowsInserted: 0, rowsIgnored: 0, rowsDropped: 0,
    rowsDroppedDecode: 0, rowsQuarantinedDecode: 0, errors: 0, missingTimestampCount: 0,
    txContextShortfalls: 0, bridgeClassificationDeferredRows: 0 };
  const counts = { apiErrors: 0, effectiveBurns: 0, bridgeBurns: 0, reviewBurns: 0, atomicRoundtripsDetected: 0 };
  const failures: string[] = [];
  let earliestMissingTimestampBlock: number | null = null;
  let earliestDecodeFailureBlock: number | null = null;
  let result: SyncMintBurnConfigResult;
  for (let attempt = 0; ; attempt++) {
    throwIfAborted(input.signal);
    const remaining = Math.max(0, input.configBudgetLimit - used);
    // Discount ONLY on attempt 0 at the exact prefetched range; never discount retries or next ranges.
    const exactPrefetch = attempt === 0
      && input.prefetchedLogs != null
      && input.prefetchedLogs.fromBlock === input.fromBlock
      && input.prefetchedLogs.scanTo === scanTo
      ? input.prefetchedLogs
      : undefined;
    const prefetchedEventCount = exactPrefetch
      ? input.config.events.filter((eventDef) => exactPrefetch.byEventLabel.get(eventDefLabel(eventDef))?.complete === true).length
      : 0;
    const minimumRequests = mintBurnScanRequestFloor({ ...input, scanTo, prefetchedEventCount }) + (attempt > 0 ? boundaryRequests : 0);
    const halfTo = input.fromBlock + Math.floor((scanTo - input.fromBlock) / 2);
    const retryMinimum = mintBurnScanRequestFloor({ ...input, scanTo: halfTo }) + boundaryRequests;
    const canReserveRetry = attempt < MINT_BURN_MAX_SCAN_ATTEMPTS - 1
      && scanTo > input.fromBlock && remaining >= minimumRequests + retryMinimum;
    const attemptBudget = { count: 0, limit: canReserveRetry
      ? Math.min(Math.max(minimumRequests, Math.ceil(remaining / 2)), remaining - retryMinimum) : remaining };
    let conservationBoundary = input.conservationBoundary;
    if (attempt > 0) {
      // A shortened prefix has different supply boundaries. Never reuse the
      // original range's audit to certify its retry.
      const boundaries = await fetchConservationBoundaries({
        requests: [{ key: input.key, config: input.config, fromBlock: input.fromBlock, toBlock: scanTo }],
        rpcEndpointsByChain: new Map([[input.config.chain.chainId, input.rpcEndpoints]]),
        budget: attemptBudget, checkedAt: input.runTimestamp, signal: input.signal, deadlineMs: input.deadlineMs,
      });
      conservationBoundary = boundaries.get(input.key);
    }
    result = await withRpcRequestScope({ kind: "config-attempt", key: input.key, affectsRun: true }, () =>
      syncMintBurnConfig({ ...input, scanTo, conservationBoundary, prefetchedLogs: exactPrefetch,
        configBudgetLimit: Math.max(0, attemptBudget.limit - attemptBudget.count) }), () => false);
    used += attemptBudget.count + result.summary.requestBudgetUsed;
    attempts.push({ scanTo, requestBudgetUsed: attemptBudget.count + result.summary.requestBudgetUsed,
      reason: result.summary.advanceReason });
    for (const field of Object.keys(totals) as Array<keyof typeof totals>) totals[field] += result.summary[field] ?? 0;
    for (const field of Object.keys(counts) as Array<keyof typeof counts>) counts[field] += result[field];
    failures.push(...result.summary.failedEventDefs);
    if (result.summary.earliestMissingTimestampBlock != null) {
      earliestMissingTimestampBlock = Math.min(earliestMissingTimestampBlock ?? Infinity, result.summary.earliestMissingTimestampBlock);
    }
    if (result.summary.earliestDecodeFailureBlock != null) {
      earliestDecodeFailureBlock = Math.min(earliestDecodeFailureBlock ?? Infinity, result.summary.earliestDecodeFailureBlock);
    }
    const decision = deriveCursorDecision(result);
    if (decision.kind === "certified-range" || decision.kind === "durable-quarantine") {
      result.cursorDecision = decision;
      result.rpcEvidenceIncomplete = false;
      // A smaller certified range is real progress, not full catch-up health.
      if (attempt > 0 && decision.kind === "certified-range") result.summary.advanceReason = "partial-frontier";
      result.summary.coverageFrontier = decision.toBlock;
      break;
    }
    const holdReason = result.summary.conservationFailure ? "no-safe-frontier" : "scan-coverage-unproven";
    result.cursorDecision = { kind: "hold", reason: holdReason };
    if (!result.summary.conservationFailure) result.summary.advanceReason = "scan-coverage-unproven";
    // A known timestamp/decode/topic frontier is a tighter safe retry target
    // than blind halving. Re-scan it; the candidate alone never becomes proof.
    let knownFrontier = result.summary.coverageFrontier != null && result.summary.coverageFrontier >= input.fromBlock
      ? result.summary.coverageFrontier : scanTo;
    for (const block of [result.summary.earliestMissingTimestampBlock, result.summary.earliestDecodeFailureBlock]) {
      if (block != null) knownFrontier = Math.min(knownFrontier, block - 1);
    }
    // Only a quarantine without a durable receipt (no block hour yet) still pins the retry below it.
    for (const quarantine of result.summary.decodeQuarantines ?? []) {
      if (!isDurableMintBurnDecodeReceipt(quarantine)) knownFrontier = Math.min(knownFrontier, quarantine.blockNumber - 1);
    }
    const candidateScanTo = knownFrontier < scanTo ? knownFrontier : halfTo;
    const remainingAfterAttempt = input.configBudgetLimit - used;
    const nextScanTo = candidateScanTo > halfTo
      && remainingAfterAttempt < mintBurnScanRequestFloor({ ...input, scanTo: candidateScanTo }) + boundaryRequests
      ? halfTo : candidateScanTo;
    if (result.summary.conservationFailure || result.summary.headFailureReason || scanTo <= input.fromBlock || nextScanTo < input.fromBlock
      || attempt + 1 >= MINT_BURN_MAX_SCAN_ATTEMPTS
      || remainingAfterAttempt < mintBurnScanRequestFloor({ ...input, scanTo: nextScanTo }) + boundaryRequests
      || (input.deadlineMs != null && Date.now() + 5_000 >= input.deadlineMs)) break;
    scanTo = nextScanTo;
  }
  return { ...result, ...counts, summary: { ...result.summary, ...totals,
    earliestMissingTimestampBlock, earliestDecodeFailureBlock,
    failedEventDefs: [...new Set(failures)], requestBudgetLimit: input.configBudgetLimit, requestBudgetUsed: used,
    scanAttempts: attempts.length, scanAttemptRanges: attempts } };
}
