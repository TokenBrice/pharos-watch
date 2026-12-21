import type { ChainRpcConfig } from "../../lib/chain-registry";
import type { EvmMulticall3Call } from "../../lib/evm-rpc";
import {
  executeEvmQuotePlan,
  type EvmQuotePlanItem,
  type EvmQuotePlanSpec,
} from "./evm-quote-plan";
import type {
  DexMeasuredExecutionBudgetStopReason,
  DexMeasuredExecutionRpcBudget,
} from "./profiles";

export type CurveGetDyQuoteFailure =
  | DexMeasuredExecutionBudgetStopReason
  | "unsupported-chain-or-pool"
  | "invalid-pinned-block"
  | "invalid-quote-input"
  | "rpc-failure"
  | "pool-revert"
  | "malformed-pool-return";

interface CurveGetDyQuoteEngineInput<TRequest> {
  requests: readonly TRequest[];
  chainRpcs: Map<string, ChainRpcConfig>;
  signal?: AbortSignal;
  rpcBudget?: DexMeasuredExecutionRpcBudget;
}

interface CurveGetDyQuoteEnginePrepared<TPlan, TEligibility, TFailure extends string> {
  plan?: TPlan;
  eligibility: TEligibility;
  failureReason?: TFailure;
}

export type CurveGetDyPlan<T> = T & {
  chain: string;
  call: EvmMulticall3Call;
};

export function makeCurveGetDyPlan<
  T extends {
    label: string;
    endpointAddress: `0x${string}`;
    callData: `0x${string}`;
    policy: { chain: string };
  },
>(encoded: T): CurveGetDyPlan<T> {
  return {
    ...encoded,
    chain: encoded.policy.chain,
    call: {
      label: encoded.label,
      target: encoded.endpointAddress,
      callData: encoded.callData,
      allowFailure: true,
    },
  };
}

interface CurveGetDyQuoteEngineDescriptor<
  TRequest,
  TPlan extends EvmQuotePlanItem,
  TEligibility,
  TOutcome,
  TFailure extends string,
> extends Omit<EvmQuotePlanSpec<TPlan, TOutcome>, "beforeBlock"> {
  prepare(
    request: TRequest,
    index: number,
  ): CurveGetDyQuoteEnginePrepared<TPlan, TEligibility, TFailure>;
  makeOutcome(
    request: TRequest,
    eligibility: TEligibility,
    failureReason?: TFailure,
  ): TOutcome;
}

export function createCurveGetDyQuoteAdapter<
  TRequest,
  TPlan extends EvmQuotePlanItem,
  TEligibility,
  TOutcome,
  TFailure extends string,
>(descriptor: CurveGetDyQuoteEngineDescriptor<TRequest, TPlan, TEligibility, TOutcome, TFailure>) {
  return async function quoteCurveGetDyRequests(
    input: CurveGetDyQuoteEngineInput<TRequest>,
  ): Promise<TOutcome[]> {
    const prepared = input.requests.map((request, index) => descriptor.prepare(request, index));
    const outcomes = input.requests.map((request, index) =>
      descriptor.makeOutcome(
        request,
        prepared[index]!.eligibility,
        prepared[index]!.failureReason,
      ),
    );
    const plans = prepared.flatMap((entry) => entry.plan ? [entry.plan] : []);
    return executeEvmQuotePlan({
      plans,
      outcomes,
      chainRpcs: input.chainRpcs,
      signal: input.signal,
      rpcBudget: input.rpcBudget,
      spec: descriptor,
    });
  };
}
