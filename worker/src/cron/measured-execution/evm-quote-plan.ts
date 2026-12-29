import { dexMeasuredQuoteCost, type DexMeasuredExecutionTarget } from "@shared/types/measured-execution";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import { throwIfAborted } from "../../lib/abort";
import { mapWithConcurrency } from "../../lib/concurrency";
import {
  fetchEvmMulticall3Aggregate3AtBlock,
  type EvmMulticall3Call,
  type EvmMulticall3Result,
} from "../../lib/evm-rpc";
import { executeAdaptiveMulticall } from "../../lib/evm-multicall-capture";
import { rawAmountToUsdOrNull, usdToRawAmount } from "./fixed-point";
import {
  DEX_MEASURED_EVM_REQUEST_TIMEOUT_MS,
  type DexMeasuredExecutionBudgetStopReason,
  type DexMeasuredExecutionRpcBudget,
  type DexMeasuredRawQuotePoint,
} from "./profiles";

const MAX_CONCURRENT_EVM_CHAIN_LANES = 3;
export const EVM_SINGLE_CALL_QUOTE_BATCH_SIZE = 8;
export const EVM_SINGLE_CALL_QUOTE_GAS = "0x1c9c380";

interface EvmSingleCallQuoteRequest {
  target: DexMeasuredExecutionTarget;
  inputUsd: number;
  endpointAddress: `0x${string}`;
}

export interface EncodedEvmSingleCallQuoteRequest extends EvmSingleCallQuoteRequest {
  index: number;
  label: string;
  amountInRaw: bigint;
  callData: `0x${string}`;
}

export interface EvmSingleCallQuoteOutcome {
  targetId: string;
  inputUsd: number;
  point?: DexMeasuredRawQuotePoint;
  failureReason?: string;
}

export interface EvmSingleCallQuoteBatchInput {
  requests: readonly EvmSingleCallQuoteRequest[];
  blockNumber: number;
  blockHash: `0x${string}`;
  chainRpcs: Map<string, ChainRpcConfig>;
  signal?: AbortSignal;
  rpcBudget?: DexMeasuredExecutionRpcBudget;
}

interface QuoteTokenAmount {
  decimals: number;
  referencePriceUsd: number;
}

export interface EvmQuotePlanItem {
  index: number;
  label: string;
  chain: string;
  blockNumber: number;
  blockHash: `0x${string}`;
  call: EvmMulticall3Call;
}

export interface EvmQuotePlanBatchInput {
  chain: string;
  calls: readonly EvmMulticall3Call[];
  blockNumber: number;
  blockHash: `0x${string}`;
  chainRpcs: Map<string, ChainRpcConfig>;
  signal?: AbortSignal;
  rpcBudget?: DexMeasuredExecutionRpcBudget;
  onBudgetStop?: (reason: DexMeasuredExecutionBudgetStopReason) => void;
}

export interface EvmQuotePlanSpec<TPlan extends EvmQuotePlanItem, TOutcome> {
  batchSize: number;
  beforeBlock?(input: {
    plans: readonly TPlan[];
    chain: string;
    blockNumber: number;
    blockHash: `0x${string}`;
    chainRpcs: Map<string, ChainRpcConfig>;
    signal?: AbortSignal;
    rpcBudget?: DexMeasuredExecutionRpcBudget;
  }): Promise<{ ok: true } | { ok: false; materialize(plan: TPlan): TOutcome }>;
  executeMulticall(input: EvmQuotePlanBatchInput): Promise<readonly EvmMulticall3Result[] | null>;
  resolveResult(plan: TPlan, result: EvmMulticall3Result): TOutcome;
  materializeTransportFailure(
    plan: TPlan,
    reason: DexMeasuredExecutionBudgetStopReason | null,
  ): TOutcome;
  adaptive?: {
    failedAttemptAccounting: "all" | "single-call";
    unattemptedResult: "failure-result" | "omit";
    retryFailedCallsIndividually?: boolean;
  };
}

export async function executeEvmQuotePlan<TPlan extends EvmQuotePlanItem, TOutcome>(input: {
  plans: readonly TPlan[];
  outcomes: TOutcome[];
  chainRpcs: Map<string, ChainRpcConfig>;
  signal?: AbortSignal;
  rpcBudget?: DexMeasuredExecutionRpcBudget;
  spec: EvmQuotePlanSpec<TPlan, TOutcome>;
}): Promise<TOutcome[]> {
  if (!Number.isSafeInteger(input.spec.batchSize) || input.spec.batchSize <= 0) {
    throw new TypeError("EVM quote-plan batch size must be a positive safe integer");
  }

  const plansByChain = new Map<string, TPlan[]>();
  for (const plan of input.plans) {
    if (!/^0x[0-9a-f]{64}$/.test(plan.blockHash)) {
      input.outcomes[plan.index] = input.spec.materializeTransportFailure(plan, null);
      continue;
    }
    const chainPlans = plansByChain.get(plan.chain) ?? [];
    chainPlans.push(plan);
    plansByChain.set(plan.chain, chainPlans);
  }

  await mapWithConcurrency([...plansByChain.entries()], MAX_CONCURRENT_EVM_CHAIN_LANES, async ([chain, chainPlans]) => {
    const plansByBlock = new Map<string, TPlan[]>();
    for (const plan of chainPlans) {
      const blockKey = `${plan.blockNumber}:${plan.blockHash}`;
      const blockPlans = plansByBlock.get(blockKey) ?? [];
      blockPlans.push(plan);
      plansByBlock.set(blockKey, blockPlans);
    }

    // A chain lane owns one request at a time. Pinned-block groups, batches,
    // adaptive fragments, and singleton retries are therefore all serialized.
    for (const blockPlans of plansByBlock.values()) {
      const { blockNumber, blockHash } = blockPlans[0]!;
      throwIfAborted(input.signal);
      const blockReadiness = await input.spec.beforeBlock?.({
        plans: blockPlans,
        chain,
        blockNumber,
        blockHash,
        chainRpcs: input.chainRpcs,
        signal: input.signal,
        rpcBudget: input.rpcBudget,
      });
      if (blockReadiness?.ok === false) {
        for (const plan of blockPlans) input.outcomes[plan.index] = blockReadiness.materialize(plan);
        continue;
      }
      for (let offset = 0; offset < blockPlans.length; offset += input.spec.batchSize) {
        throwIfAborted(input.signal);
        const chunk = blockPlans.slice(offset, offset + input.spec.batchSize);
        const calls = chunk.map((plan) => plan.call);
        const resultsByLabel = new Map<string, EvmMulticall3Result>();
        const transportFailureLabels = new Set<string>();
        const budgetStopReasonsByLabel = new Map<string, DexMeasuredExecutionBudgetStopReason>();

        if (input.spec.adaptive) {
          const singletonLabels = new Set<string>();
          const executeAdaptive = async (adaptiveCalls: readonly EvmMulticall3Call[]) =>
            executeAdaptiveMulticall<EvmMulticall3Call, EvmMulticall3Result>({
              chain,
              calls: adaptiveCalls,
              blockNumber,
              signal: input.signal,
              execute: ({ chain: requestChain, calls: requestCalls, blockNumber: requestBlock, signal, onBudgetStop }) => {
                if (requestCalls.length === 1) singletonLabels.add(requestCalls[0]!.label);
                return input.spec.executeMulticall({
                  chain: requestChain,
                  calls: requestCalls,
                  blockNumber: requestBlock,
                  blockHash,
                  chainRpcs: input.chainRpcs,
                  signal,
                  rpcBudget: input.rpcBudget,
                  onBudgetStop,
                });
              },
              failureResult: (call) => ({ label: call.label, success: false, returnData: "0x" }),
              getLabel: (call) => call.label,
              ...(input.rpcBudget
                ? { deadlineMs: input.rpcBudget.deadlineMs, budget: input.rpcBudget }
                : {}),
              failedAttemptAccounting: input.spec.adaptive!.failedAttemptAccounting,
              unattemptedResult: input.spec.adaptive!.unattemptedResult,
            });

          const initial = await executeAdaptive(calls);
          for (const result of initial.results) resultsByLabel.set(result.label, result);
          for (const label of initial.unattemptedLabels) transportFailureLabels.add(label);
          for (const [label, reason] of initial.budgetStopReasonsByLabel) {
            budgetStopReasonsByLabel.set(label, reason);
          }

          if (input.spec.adaptive.retryFailedCallsIndividually) {
            for (const call of calls) {
              // Aggregate gas pressure can surface as a wrapped revert with data.
              // Only an isolated EVM failure is conclusive at this block.
              const result = resultsByLabel.get(call.label);
              if (result?.success || budgetStopReasonsByLabel.has(call.label)) continue;
              if (singletonLabels.has(call.label) && !transportFailureLabels.has(call.label)) continue;
              throwIfAborted(input.signal);
              const retry = await executeAdaptive([call]);
              for (const result of retry.results) resultsByLabel.set(result.label, result);
              for (const [label, reason] of retry.budgetStopReasonsByLabel) {
                budgetStopReasonsByLabel.set(label, reason);
              }
              if (retry.unattemptedLabels.includes(call.label)) transportFailureLabels.add(call.label);
              else transportFailureLabels.delete(call.label);
            }
          }
        } else if (input.rpcBudget && !input.rpcBudget.canRequestChain(chain)) {
          const reason = input.rpcBudget.stopReason;
          for (const plan of chunk) input.outcomes[plan.index] = input.spec.materializeTransportFailure(plan, reason);
          continue;
        } else {
          const results = await input.spec.executeMulticall({
            chain,
            calls,
            blockNumber,
            blockHash,
            chainRpcs: input.chainRpcs,
            signal: input.signal,
            rpcBudget: input.rpcBudget,
          });
          input.rpcBudget?.recordChainResult(chain, results != null);
          if (results == null) {
            const reason = input.rpcBudget?.stopReason ?? null;
            for (const plan of chunk) input.outcomes[plan.index] = input.spec.materializeTransportFailure(plan, reason);
            continue;
          }
          for (const result of results) resultsByLabel.set(result.label, result);
        }

        for (const plan of chunk) {
          const budgetReason = budgetStopReasonsByLabel.get(plan.label) ?? null;
          const result = resultsByLabel.get(plan.label);
          input.outcomes[plan.index] =
            budgetReason != null || result == null || transportFailureLabels.has(plan.label)
              ? input.spec.materializeTransportFailure(plan, budgetReason)
              : input.spec.resolveResult(plan, result);
        }
      }
    }
  });
  return input.outcomes;
}

export function materializeEvmQuotePoint(input: {
  amountInRaw: bigint;
  amountOutRaw: bigint;
  callData: string;
  returnData: string;
  tokenIn: QuoteTokenAmount;
  tokenOut: QuoteTokenAmount;
  adapterMetadata: Record<string, string | number | boolean>;
  reverted?: boolean;
}): DexMeasuredRawQuotePoint | null {
  const inputUsd = rawAmountToUsdOrNull(
    input.amountInRaw,
    input.tokenIn.decimals,
    input.tokenIn.referencePriceUsd,
  );
  const outputUsd = rawAmountToUsdOrNull(
    input.amountOutRaw,
    input.tokenOut.decimals,
    input.tokenOut.referencePriceUsd,
  );
  if (inputUsd == null || inputUsd <= 0 || outputUsd == null || outputUsd < 0) return null;
  const cost = dexMeasuredQuoteCost(inputUsd, outputUsd);
  if (cost == null) return null;
  return {
    amountInRaw: input.amountInRaw.toString(),
    amountOutRaw: input.amountOutRaw.toString(),
    callData: input.callData.toLowerCase(),
    returnData: input.returnData.toLowerCase() as `0x${string}`,
    inputUsd,
    outputUsd,
    costBps: cost.costBps,
    passesCostBound: cost.passesCostBound,
    ...(input.reverted ? { reverted: true } : {}),
    adapterMetadata: input.adapterMetadata,
  };
}

/**
 * The one Multicall3 transport every non-retrying quote plan uses: request
 * timeout, budget deadline, budget-stop reporting and batch capping.
 */
export function createEvmQuotePlanMulticallExecutor(options: {
  gas?: string;
  maxBatchSize?: number;
  /** Split reviewed multi-call quote aggregates on deterministic OOG; singleton failover is unchanged. */
  splitOnExecutionBudgetError?: boolean;
  /** All calls for one route must fail over together. */
  atomicCallCount?: number;
}): (input: EvmQuotePlanBatchInput) => Promise<EvmMulticall3Result[] | null> {
  return ({ chain, calls, blockNumber, blockHash, chainRpcs, signal, rpcBudget, onBudgetStop }) =>
    fetchEvmMulticall3Aggregate3AtBlock(chain, calls, blockNumber, {
      chainRpcs,
      stateBlockHash: blockHash,
      signal,
      timeoutMs: DEX_MEASURED_EVM_REQUEST_TIMEOUT_MS,
      ...rpcBudget?.requestOptions,
      ...(rpcBudget ? { deadlineMs: rpcBudget.deadlineMs } : {}),
      ...(rpcBudget ? { beforeRequest: () => {
        const consumed = rpcBudget.tryConsume();
        const reason = rpcBudget.stopReason;
        if (!consumed && reason) onBudgetStop?.(reason);
        return consumed;
      } } : {}),
      maxRetries: 0,
      stopOnExecutionBudgetError: options.splitOnExecutionBudgetError === true && calls.length > (options.atomicCallCount ?? 1),
      ...(options.gas ? { gas: options.gas } : {}),
      multicallBatchSize: options.maxBatchSize == null
        ? calls.length
        : Math.min(options.maxBatchSize, calls.length),
    });
}

/** One encoded call per request, addressed to that request's execution endpoint. */
function buildEvmSingleCallQuotePlans<
  TEncoded extends {
    index: number;
    label: string;
    endpointAddress: `0x${string}`;
    callData: `0x${string}`;
    target: { chain: string };
  },
>(encoded: readonly (TEncoded | null)[], blockNumber: number, blockHash: `0x${string}`): Array<TEncoded & EvmQuotePlanItem> {
  return encoded.flatMap((request) => request ? [{
    ...request,
    chain: request.target.chain,
    blockNumber,
    blockHash,
    call: {
      label: request.label,
      target: request.endpointAddress,
      callData: request.callData,
      allowFailure: true,
    },
  }] : []);
}

/** A reverted quote is published as a zero-output point, never dropped. */
function materializeRevertedEvmQuotePoint(
  request: {
    amountInRaw: bigint;
    callData: string;
    target: { tokenIn: QuoteTokenAmount; tokenOut: QuoteTokenAmount };
  },
  result: EvmMulticall3Result,
): DexMeasuredRawQuotePoint {
  return materializeEvmQuotePoint({
    amountInRaw: request.amountInRaw,
    amountOutRaw: 0n,
    callData: request.callData,
    returnData: result.returnData,
    tokenIn: request.target.tokenIn,
    tokenOut: request.target.tokenOut,
    reverted: true,
    adapterMetadata: { executionReverted: true },
  })!;
}

export function executeEvmSingleCallQuotes(input: EvmSingleCallQuoteBatchInput, policy: {
  maxRawAmount: bigint;
  isValidTarget(target: DexMeasuredExecutionTarget): boolean;
  encodeCall(target: DexMeasuredExecutionTarget, amountInRaw: bigint): `0x${string}`;
  decodePoint(request: EncodedEvmSingleCallQuoteRequest, result: EvmMulticall3Result): DexMeasuredRawQuotePoint | null;
  executeMulticall: EvmQuotePlanSpec<EvmQuotePlanItem, EvmSingleCallQuoteOutcome>["executeMulticall"];
  retryFailedCallsIndividually: boolean;
  emptyRevert: "zero-output" | "failure";
  /** Reverts that carry data. "failure" suits endpoints whose own revert proves nothing about the pool. */
  dataRevert?: "zero-output" | "failure";
}): Promise<EvmSingleCallQuoteOutcome[]> {
  const encoded = input.requests.map((request, index): EncodedEvmSingleCallQuoteRequest | null => {
    const amountInRaw = usdToRawAmount(
      request.inputUsd,
      request.target.tokenIn.decimals,
      request.target.tokenIn.referencePriceUsd,
      { maxRawAmount: policy.maxRawAmount },
    );
    if (amountInRaw == null || !policy.isValidTarget(request.target)) return null;
    try {
      return {
        ...request,
        index,
        label: `${index}:${request.target.targetId}`,
        amountInRaw,
        callData: policy.encodeCall(request.target, amountInRaw),
      };
    } catch {
      return null;
    }
  });
  const outcomes = input.requests.map<EvmSingleCallQuoteOutcome>((request, index) =>
    encoded[index] == null
      ? { targetId: request.target.targetId, inputUsd: request.inputUsd, failureReason: "invalid-quote-input" }
      : { targetId: request.target.targetId, inputUsd: request.inputUsd },
  );
  const plans = buildEvmSingleCallQuotePlans(encoded, input.blockNumber, input.blockHash);
  return executeEvmQuotePlan({
    plans,
    outcomes,
    chainRpcs: input.chainRpcs,
    signal: input.signal,
    rpcBudget: input.rpcBudget,
    spec: {
      batchSize: EVM_SINGLE_CALL_QUOTE_BATCH_SIZE,
      executeMulticall: policy.executeMulticall,
      adaptive: {
        failedAttemptAccounting: "single-call",
        unattemptedResult: "failure-result",
        retryFailedCallsIndividually: policy.retryFailedCallsIndividually,
      },
      materializeTransportFailure: (request, reason) => ({
        targetId: request.target.targetId,
        inputUsd: request.inputUsd,
        failureReason: reason ?? "quoter-rpc-unavailable",
      }),
      resolveResult: (request, result) => {
        if (!result.success) {
          if (result.returnData !== "0x" && policy.dataRevert === "failure") {
            return { targetId: request.target.targetId, inputUsd: request.inputUsd, failureReason: "quoter-revert" };
          }
          return result.returnData === "0x" && policy.emptyRevert === "failure"
            ? { targetId: request.target.targetId, inputUsd: request.inputUsd, failureReason: "quoter-empty-revert" }
            : { targetId: request.target.targetId, inputUsd: request.inputUsd, point: materializeRevertedEvmQuotePoint(request, result) };
        }
        const point = policy.decodePoint(request, result);
        return point
          ? { targetId: request.target.targetId, inputUsd: request.inputUsd, point }
          : { targetId: request.target.targetId, inputUsd: request.inputUsd, failureReason: "quoter-invalid-result" };
      },
    },
  });
}
