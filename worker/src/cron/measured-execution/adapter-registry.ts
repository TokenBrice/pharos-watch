import {
  getCurveCompositePolicy,
  matchesCurveCompositeTarget,
  type CurveCompositePoolPolicy,
} from "@shared/lib/curve-composite-policies";
import {
  getDexExecutionCapabilityRegistration,
  isDexExecutionProfileAdmittedForScoring,
  type DexExecutionCapabilityRegistration,
} from "@shared/lib/p4-exit-route-capability-policy";
import {
  DEX_EXACT_QUOTE_ADAPTER_IDS,
  type DexMeasuredExecutionCurveCompositeProof,
  type DexMeasuredExecutionFluidDexPoolProof,
  type DexMeasuredExecutionPoolBindingProof,
  type DexMeasuredExecutionProfile,
  type DexMeasuredExecutionRegistryBindingProof,
  type DexMeasuredExecutionStableSwapNgFactoryBindingProof,
  type DexMeasuredExecutionTarget,
  type DexMeasuredExecutionUniswapV4PoolProof,
} from "@shared/types/measured-execution";
import { throwIfAborted } from "../../lib/abort";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import { mapWithConcurrency } from "../../lib/concurrency";
import {
  quoteCurveCompositeRequests,
  validateCurveCompositeProfileProof,
  verifyCurveCompositeDeployment,
  type CurveCompositeRuntimeEvidence,
} from "./curve-composite";
import {
  getCurveCryptoSwapReviewedPolicy,
  quoteCurveCryptoSwapRequests,
  validateCurveCryptoSwapProfileProof,
  verifyCurveCryptoSwapDeployment,
  type CurveCryptoSwapPoolPolicy,
  type CurveCryptoSwapRuntimeEvidence,
} from "./curve-cryptoswap";
import {
  getCurveStableSwapPolicy,
  quoteCurveStableSwapRequests,
  validateCurveStableSwapProfileProof,
  verifyCurveStableSwapDeployment,
  type CurveStableSwapPoolPolicy,
  type CurveStableSwapRuntimeEvidence,
} from "./curve-stableswap";
import {
  getCurveStableSwapNgPolicy,
  quoteCurveStableSwapNgRequests,
  validateCurveStableSwapNgProfileProof,
  verifyCurveStableSwapNgDeployment,
  type CurveStableSwapNgPoolPolicy,
  type CurveStableSwapNgRuntimeEvidence,
} from "./curve-stableswap-ng";
import { canonicalEvmHash } from "../../lib/evm-abi-codec";
import {
  getFluidDexDeployment,
  quoteFluidDexRequests,
  resolveFluidDexPoolBindings,
  validateFluidDexProfileProof,
  verifyFluidDexDeployment,
  type FluidDexDeployment,
  type FluidDexRuntimeEvidence,
} from "./fluid-dex";
import {
  DEX_MEASURED_EMPTY_POOL_REPROBE_SEC,
  type PositiveEmptyPoolProof,
} from "./persistence";
import type {
  DexMeasuredExecutionRpcBudget,
  DexMeasuredRawQuotePoint,
} from "./profiles";
import {
  quoteQuoterV2Requests,
  resolveQuoterV2PoolBindings,
  validateQuoterV2ProfileProof,
} from "./quoter-v2";
import {
  getDexMeasuredExecutionDeployment,
  isDexMeasuredExecutionDeploymentScoreEligible,
  verifyDexMeasuredExecutionDeployment,
  type DexMeasuredExecutionDeployment,
} from "./registry";
import {
  getUniswapV4Deployment,
  quoteUniswapV4Requests,
  resolveUniswapV4PoolBindings,
  validateUniswapV4ProfileProof,
  verifyUniswapV4Deployment,
  type UniswapV4Deployment,
  type UniswapV4RuntimeEvidence,
} from "./uniswap-v4";

export type TargetDeployment =
  | { kind: "quoter-v2"; config: DexMeasuredExecutionDeployment }
  | { kind: "uniswap-v4"; config: UniswapV4Deployment }
  | { kind: "fluid-dex"; config: FluidDexDeployment }
  | {
      kind: "curve-cryptoswap";
      config: CurveCryptoSwapPoolPolicy & { endpointAddress: `0x${string}` };
    }
  | {
      kind: "curve-stableswap";
      config: CurveStableSwapPoolPolicy & { endpointAddress: `0x${string}` };
    }
  | {
      kind: "curve-stableswap-ng";
      config: CurveStableSwapNgPoolPolicy & { endpointAddress: `0x${string}` };
    }
  | {
      kind: "curve-composite";
      config: CurveCompositePoolPolicy & { endpointAddress: `0x${string}` };
    };

export type MeasuredExecutionAdapterKind = TargetDeployment["kind"];

/** Fixed-code policies require their pin; reviewed families prove dependencies at quote time. */
export type ResolvedDeploymentEndpoint =
  | { endpointAddress: string; expectedCodeHash: string }
  | {
      poolAddress: string;
      expectedPoolCodeHash?: string;
      identityAnchor?: "pinned-pool-code" | "reviewed-deployment-family";
    };

export interface TargetQuoteState {
  target: DexMeasuredExecutionTarget;
  deployment: TargetDeployment | null;
  blockNumber: number | null;
  blockHash: `0x${string}` | null;
  blockObservedAt: number | null;
  endpointCodeHash: `0x${string}` | null;
  curveRuntimeEvidence: CurveCryptoSwapRuntimeEvidence | null;
  curveStableSwapRuntimeEvidence: CurveStableSwapRuntimeEvidence | null;
  curveStableSwapNgRuntimeEvidence: CurveStableSwapNgRuntimeEvidence | null;
  curveCompositeRuntimeEvidence: CurveCompositeRuntimeEvidence | null;
  uniswapV4RuntimeEvidence: UniswapV4RuntimeEvidence | null;
  fluidDexRuntimeEvidence: FluidDexRuntimeEvidence | null;
  poolBindingProof: DexMeasuredExecutionPoolBindingProof | null;
  registryBindingProof: DexMeasuredExecutionRegistryBindingProof | null;
  stableSwapNgFactoryBindingProof: DexMeasuredExecutionStableSwapNgFactoryBindingProof | null;
  curveCompositeProof: DexMeasuredExecutionCurveCompositeProof | null;
  uniswapV4PoolProof: DexMeasuredExecutionUniswapV4PoolProof | null;
  fluidDexPoolProof: DexMeasuredExecutionFluidDexPoolProof | null;
  points: DexMeasuredRawQuotePoint[];
  failedReason: string | null;
  stopped: boolean;
  bracket: { lowerPassingUsd: number; upperFailingUsd: number } | null;
  emptyPoolProof: PositiveEmptyPoolProof | null;
}

export interface MeasuredQuoteAdapterRequest {
  state: TargetQuoteState;
  inputUsd: number;
}

export interface MeasuredQuoteAdapterContext {
  requests: readonly MeasuredQuoteAdapterRequest[];
  chainRpcs: Map<string, ChainRpcConfig>;
  signal?: AbortSignal;
  rpcBudget: DexMeasuredExecutionRpcBudget;
}

export type MeasuredQuoteAdapterRunner = (input: MeasuredQuoteAdapterContext) => Promise<void>;

export type DeploymentVerification =
  | { ok: false; reason: string }
  | { ok: true; patch: Partial<TargetQuoteState> };

export interface AdapterPoolBindingContext {
  states: readonly TargetQuoteState[];
  quoteGenerationId: string;
  chainRpcs: Map<string, ChainRpcConfig>;
  signal?: AbortSignal;
  rpcBudget: DexMeasuredExecutionRpcBudget;
  markBudgetStop: (states: readonly TargetQuoteState[], reason: string | null) => void;
}

export type AdapterProfileProofPatch = Partial<
  Pick<
    DexMeasuredExecutionProfile,
    | "poolBindingProof"
    | "registryBindingProof"
    | "stableSwapNgFactoryBindingProof"
    | "curveCompositeProof"
    | "uniswapV4PoolProof"
    | "fluidDexPoolProof"
  >
>;

export interface MeasuredExecutionAdapter {
  readonly kind: MeasuredExecutionAdapterKind;
  readonly hasAdapterOwnedSourceHeader: boolean;
  readonly requiresProtocolMatchInLane: boolean;
  resolveTargetDeployment(target: DexMeasuredExecutionTarget): TargetDeployment | null;
  resolveProfileDeployment(profile: DexMeasuredExecutionProfile): ResolvedDeploymentEndpoint | null;
  isScoreEligible(
    target: DexMeasuredExecutionTarget,
    deployment: TargetDeployment,
    registration: DexExecutionCapabilityRegistration,
  ): boolean;
  isInShadowLane(
    target: DexMeasuredExecutionTarget,
    deployment: TargetDeployment,
    registration: DexExecutionCapabilityRegistration,
  ): boolean;
  verify(input: {
    deployment: TargetDeployment;
    blockNumber: number;
    blockHash: `0x${string}` | null;
    nowSec: number;
    chainRpcs: Map<string, ChainRpcConfig>;
    signal?: AbortSignal;
    rpcBudget: DexMeasuredExecutionRpcBudget;
  }): Promise<DeploymentVerification>;
  bindPools?(input: AdapterPoolBindingContext): Promise<void>;
  isReadyForQuote(state: TargetQuoteState): boolean;
  quote: MeasuredQuoteAdapterRunner;
  validateProfile: (profile: DexMeasuredExecutionProfile) => string[];
  toProfileProofs(state: TargetQuoteState): AdapterProfileProofPatch;
}

function applyQuoteOutcome(
  state: TargetQuoteState,
  outcome: { point?: DexMeasuredRawQuotePoint; failureReason?: string },
): void {
  if (!outcome.point) {
    const failureReason = outcome.failureReason?.trim();
    state.failedReason = failureReason || "quote-failed";
    return;
  }
  state.points.push(outcome.point);
  if (!outcome.point.passesCostBound) {
    state.stopped = true;
    const passing = state.points
      .filter((point) => point.passesCostBound && point.inputUsd < outcome.point!.inputUsd)
      .sort((left, right) => right.inputUsd - left.inputUsd)[0];
    state.bracket = passing ? { lowerPassingUsd: passing.inputUsd, upperFailingUsd: outcome.point.inputUsd } : null;
  }
}

type QuoteOutcomeLike = { point?: DexMeasuredRawQuotePoint; failureReason?: string };

function createMeasuredQuoteRunner<TRequest>(
  buildRequest: (request: MeasuredQuoteAdapterRequest) => TRequest,
  quote: (
    input: MeasuredQuoteAdapterContext,
    requests: readonly TRequest[],
  ) => Promise<readonly QuoteOutcomeLike[]>,
): MeasuredQuoteAdapterRunner {
  return async (input) => {
    const outcomes = await quote(input, input.requests.map(buildRequest));
    for (let index = 0; index < input.requests.length; index += 1) {
      applyQuoteOutcome(input.requests[index]!.state, outcomes[index] ?? { failureReason: "quote-failed" });
    }
  };
}

function createSingleBlockQuoteRunner(
  quote: typeof quoteQuoterV2Requests | typeof quoteUniswapV4Requests,
): MeasuredQuoteAdapterRunner {
  return createMeasuredQuoteRunner(
    ({ state, inputUsd }) => ({
      target: state.target,
      inputUsd,
      endpointAddress: state.deployment!.config.endpointAddress,
    }),
    (input, requests) => quote({
      requests,
      blockNumber: input.requests[0]!.state.blockNumber!,
      blockHash: input.requests[0]!.state.blockHash!,
      chainRpcs: input.chainRpcs,
      signal: input.signal,
      rpcBudget: input.rpcBudget,
    }),
  );
}

function createCurveEvidenceQuoteRunner<TEvidence>(
  selectEvidence: (state: TargetQuoteState) => TEvidence | null,
  quote: (input: {
    requests: readonly {
      target: DexMeasuredExecutionTarget;
      inputUsd: number;
      blockNumber: number;
      blockHash: `0x${string}`;
      blockObservedAt: number;
      endpointAddress: `0x${string}`;
      runtimeEvidence?: TEvidence;
    }[];
    chainRpcs: Map<string, ChainRpcConfig>;
    signal?: AbortSignal;
    rpcBudget: DexMeasuredExecutionRpcBudget;
  }) => Promise<readonly QuoteOutcomeLike[]>,
): MeasuredQuoteAdapterRunner {
  return createMeasuredQuoteRunner(
    ({ state, inputUsd }) => ({
      target: state.target,
      inputUsd,
      blockNumber: state.blockNumber!,
      blockHash: state.blockHash!,
      blockObservedAt: state.blockObservedAt!,
      endpointAddress: state.deployment!.config.endpointAddress,
      runtimeEvidence: selectEvidence(state) ?? undefined,
    }),
    (input, requests) => quote({ requests, chainRpcs: input.chainRpcs, signal: input.signal, rpcBudget: input.rpcBudget }),
  );
}

function extractCurvePoolEndpoint(target: DexMeasuredExecutionTarget): string | null {
  const prefix = `${target.chain.trim().toLowerCase()}:`;
  if (!target.poolId.toLowerCase().startsWith(prefix)) return null;
  return target.poolId.slice(prefix.length).toLowerCase();
}

function groupStatesByChain(
  states: readonly TargetQuoteState[],
  predicate: (state: TargetQuoteState) => boolean,
): Map<string, TargetQuoteState[]> {
  const byChain = new Map<string, TargetQuoteState[]>();
  for (const state of states) {
    if (!predicate(state)) continue;
    const rows = byChain.get(state.target.chain) ?? [];
    rows.push(state);
    byChain.set(state.target.chain, rows);
  }
  return byChain;
}

const ADAPTER_KIND_BY_ADAPTER_ID: Readonly<Record<string, MeasuredExecutionAdapterKind>> = {
  [DEX_EXACT_QUOTE_ADAPTER_IDS.quoterV2]: "quoter-v2",
  [DEX_EXACT_QUOTE_ADAPTER_IDS.uniswapV4]: "uniswap-v4",
  [DEX_EXACT_QUOTE_ADAPTER_IDS.fluidDex]: "fluid-dex",
  [DEX_EXACT_QUOTE_ADAPTER_IDS.curveCryptoSwap]: "curve-cryptoswap",
  [DEX_EXACT_QUOTE_ADAPTER_IDS.curveStableSwap]: "curve-stableswap",
  [DEX_EXACT_QUOTE_ADAPTER_IDS.curveStableSwapNg]: "curve-stableswap-ng",
  [DEX_EXACT_QUOTE_ADAPTER_IDS.curveComposite]: "curve-composite",
};

/** Binding pass order matching the lane's original per-adapter execution order. */
export const POOL_BINDING_ADAPTER_KINDS: readonly MeasuredExecutionAdapterKind[] = [
  "uniswap-v4",
  "fluid-dex",
  "quoter-v2",
];

/**
 * The closed measured-execution adapter registry consumed by `admission.ts`,
 * `join.ts`, and `sync.ts`. Per-kind hooks own deployment resolution,
 * verification, pool binding, quoting, profile validation, and proof shaping.
 */
export const MEASURED_EXECUTION_ADAPTER_REGISTRY: Readonly<
  Record<MeasuredExecutionAdapterKind, MeasuredExecutionAdapter>
> = {
  "quoter-v2": {
    kind: "quoter-v2",
    hasAdapterOwnedSourceHeader: false,
    requiresProtocolMatchInLane: true,
    resolveTargetDeployment(target) {
      const deployment = getDexMeasuredExecutionDeployment(target.adapterProfileId, target.chain);
      return deployment ? { kind: "quoter-v2", config: deployment } : null;
    },
    resolveProfileDeployment(profile) {
      return getDexMeasuredExecutionDeployment(profile.adapterProfileId, profile.chain);
    },
    isScoreEligible(target) {
      return isDexMeasuredExecutionDeploymentScoreEligible(target.adapterProfileId, target.chain);
    },
    isInShadowLane(target) {
      return !isDexMeasuredExecutionDeploymentScoreEligible(target.adapterProfileId, target.chain);
    },
    async verify({ deployment, blockNumber, blockHash, chainRpcs, signal, rpcBudget }) {
      if (deployment.kind !== "quoter-v2") throw new TypeError("QuoterV2 deployment kind mismatch");
      const verified = await verifyDexMeasuredExecutionDeployment({
        deployment: deployment.config, blockNumber, blockHash: blockHash!, chainRpcs, signal, rpcBudget,
      });
      return verified.ok ? { ok: true, patch: { endpointCodeHash: verified.codeHash } } : verified;
    },
    async bindPools({ states, chainRpcs, signal, rpcBudget, markBudgetStop }) {
      const byChain = groupStatesByChain(
        states,
        (state) => !state.failedReason && state.deployment?.kind === "quoter-v2" && state.blockNumber != null && Boolean(state.endpointCodeHash),
      );
      await mapWithConcurrency([...byChain.values()], 3, async (rows) => {
        const rowsByFactory = new Map<string, TargetQuoteState[]>();
        for (const state of rows) {
          const deployment = state.deployment!;
          if (deployment.kind !== "quoter-v2") continue;
          const key = `${deployment.config.adapterProfileId}:${deployment.config.factoryAddress}`;
          const deploymentRows = rowsByFactory.get(key) ?? [];
          deploymentRows.push(state);
          rowsByFactory.set(key, deploymentRows);
        }
        for (const deploymentRows of rowsByFactory.values()) {
          throwIfAborted(signal);
          const deployment = deploymentRows[0]!.deployment!;
          if (deployment.kind !== "quoter-v2") continue;
          const outcomes = await resolveQuoterV2PoolBindings({
            requests: deploymentRows.map((state) => ({
              target: state.target,
              factoryAddress: deployment.config.factoryAddress,
              factoryCodeHash: deployment.config.expectedFactoryCodeHash,
            })),
            blockNumber: deploymentRows[0]!.blockNumber!,
            blockHash: deploymentRows[0]!.blockHash!,
            chainRpcs,
            signal,
            rpcBudget,
          });
          outcomes.forEach((outcome, index) => {
            const state = deploymentRows[index]!;
            if (outcome.proof) state.poolBindingProof = outcome.proof;
            else if (rpcBudget.stopReason) markBudgetStop([state], rpcBudget.stopReason);
            else state.failedReason = outcome.failureReason ?? "factory-pool-binding-failed";
          });
          if (rpcBudget.stopReason) break;
        }
      });
    },
    isReadyForQuote: (state) => state.poolBindingProof != null,
    quote: createSingleBlockQuoteRunner(quoteQuoterV2Requests),
    validateProfile: validateQuoterV2ProfileProof,
    toProfileProofs: (state) => (state.poolBindingProof ? { poolBindingProof: state.poolBindingProof } : {}),
  },
  "uniswap-v4": {
    kind: "uniswap-v4",
    hasAdapterOwnedSourceHeader: false,
    requiresProtocolMatchInLane: true,
    resolveTargetDeployment(target) {
      const deployment = getUniswapV4Deployment(target.chain);
      return deployment ? { kind: "uniswap-v4", config: deployment } : null;
    },
    resolveProfileDeployment(profile) {
      return getUniswapV4Deployment(profile.chain);
    },
    isScoreEligible(_target, deployment) {
      return deployment.kind === "uniswap-v4" && deployment.config.mode === "active" && deployment.config.scoreEligible === true;
    },
    isInShadowLane(_target, deployment) {
      return deployment.kind === "uniswap-v4" && deployment.config.mode === "shadow";
    },
    async verify({ deployment, blockNumber, blockHash, chainRpcs, signal, rpcBudget }) {
      if (deployment.kind !== "uniswap-v4") throw new TypeError("Uniswap V4 deployment kind mismatch");
      const verified = await verifyUniswapV4Deployment({
        deployment: deployment.config, blockNumber, blockHash: blockHash!, chainRpcs, signal, rpcBudget,
      });
      return verified.ok
        ? { ok: true, patch: { endpointCodeHash: verified.codeHash, uniswapV4RuntimeEvidence: verified.runtimeEvidence } }
        : verified;
    },
    async bindPools({ states, quoteGenerationId, chainRpcs, signal, rpcBudget, markBudgetStop }) {
      const byChain = groupStatesByChain(
        states,
        (state) =>
          !state.failedReason &&
          state.deployment?.kind === "uniswap-v4" &&
          state.blockNumber != null &&
          Boolean(state.endpointCodeHash) &&
          Boolean(state.uniswapV4RuntimeEvidence),
      );
      await mapWithConcurrency([...byChain.values()], 3, async (rows) => {
        const outcomes = await resolveUniswapV4PoolBindings({
          requests: rows.map((state) => ({
            target: state.target,
            deployment: state.deployment!.config as UniswapV4Deployment,
            runtimeEvidence: state.uniswapV4RuntimeEvidence!,
          })),
          blockNumber: rows[0]!.blockNumber!,
          blockHash: rows[0]!.blockHash!,
          chainRpcs,
          signal,
          rpcBudget,
        });
        outcomes.forEach((outcome, index) => {
          const state = rows[index]!;
          if (outcome.emptyPoolState) {
            state.emptyPoolProof = {
              adapterProfileId: state.target.adapterProfileId,
              targetId: state.target.targetId,
              emptyPoolObservation: {
                observedAtSec: state.blockObservedAt!,
                sourceQuoteGenerationId: quoteGenerationId,
                ...outcome.emptyPoolState,
              },
              reprobeEligibleAtSec: state.blockObservedAt! + DEX_MEASURED_EMPTY_POOL_REPROBE_SEC,
              reused: false,
            };
          }
          if (outcome.proof) state.uniswapV4PoolProof = outcome.proof;
          else if (rpcBudget.stopReason) markBudgetStop([state], rpcBudget.stopReason);
          else state.failedReason = outcome.failureReason ?? "v4-pool-binding-failed";
        });
      });
    },
    isReadyForQuote: (state) => state.uniswapV4PoolProof != null,
    quote: createSingleBlockQuoteRunner(quoteUniswapV4Requests),
    validateProfile: validateUniswapV4ProfileProof,
    toProfileProofs: (state) => (state.uniswapV4PoolProof ? { uniswapV4PoolProof: state.uniswapV4PoolProof } : {}),
  },
  "fluid-dex": {
    kind: "fluid-dex",
    hasAdapterOwnedSourceHeader: false,
    requiresProtocolMatchInLane: true,
    resolveTargetDeployment(target) {
      const deployment = getFluidDexDeployment(target.chain);
      return deployment ? { kind: "fluid-dex", config: deployment } : null;
    },
    resolveProfileDeployment(profile) {
      return getFluidDexDeployment(profile.chain);
    },
    isScoreEligible(target, _deployment, registration) {
      return isDexExecutionProfileAdmittedForScoring(target, registration);
    },
    isInShadowLane(target, _deployment, registration) {
      return !isDexExecutionProfileAdmittedForScoring(target, registration);
    },
    async verify({ deployment, blockNumber, blockHash, chainRpcs, signal, rpcBudget }) {
      if (deployment.kind !== "fluid-dex") throw new TypeError("Fluid DEX deployment kind mismatch");
      const verified = await verifyFluidDexDeployment({
        deployment: deployment.config, blockNumber, blockHash: blockHash!, chainRpcs, signal, rpcBudget,
      });
      return verified.ok
        ? { ok: true, patch: { endpointCodeHash: verified.codeHash, fluidDexRuntimeEvidence: verified.runtimeEvidence } }
        : verified;
    },
    async bindPools({ states, chainRpcs, signal, rpcBudget, markBudgetStop }) {
      const byChain = groupStatesByChain(
        states,
        (state) =>
          !state.failedReason &&
          state.deployment?.kind === "fluid-dex" &&
          state.blockNumber != null &&
          Boolean(state.endpointCodeHash) &&
          Boolean(state.fluidDexRuntimeEvidence),
      );
      await mapWithConcurrency([...byChain.values()], 3, async (rows) => {
        const outcomes = await resolveFluidDexPoolBindings({
          requests: rows.map((state) => ({
            target: state.target,
            deployment: state.deployment!.config as FluidDexDeployment,
            runtimeEvidence: state.fluidDexRuntimeEvidence!,
          })),
          blockNumber: rows[0]!.blockNumber!,
          blockHash: rows[0]!.blockHash!,
          chainRpcs,
          signal,
          rpcBudget,
        });
        outcomes.forEach((outcome, index) => {
          const state = rows[index]!;
          if (outcome.proof) state.fluidDexPoolProof = outcome.proof;
          else if (rpcBudget.stopReason) markBudgetStop([state], rpcBudget.stopReason);
          else state.failedReason = outcome.failureReason ?? "fluid-pool-binding-failed";
        });
      });
    },
    isReadyForQuote: (state) => state.fluidDexPoolProof != null,
    quote: createMeasuredQuoteRunner(
      ({ state, inputUsd }) => ({
        target: state.target,
        inputUsd,
        endpointAddress: state.deployment!.config.endpointAddress,
        outputLiquidityLayerCapRaw: BigInt(state.fluidDexPoolProof!.outputLiquidityLayerCapRaw),
      }),
      (input, requests) => quoteFluidDexRequests({
        requests,
        blockNumber: input.requests[0]!.state.blockNumber!,
        blockHash: input.requests[0]!.state.blockHash!,
        chainRpcs: input.chainRpcs,
        signal: input.signal,
        rpcBudget: input.rpcBudget,
      }),
    ),
    validateProfile: validateFluidDexProfileProof,
    toProfileProofs: (state) => (state.fluidDexPoolProof ? { fluidDexPoolProof: state.fluidDexPoolProof } : {}),
  },
  "curve-cryptoswap": {
    kind: "curve-cryptoswap",
    hasAdapterOwnedSourceHeader: false,
    requiresProtocolMatchInLane: false,
    resolveTargetDeployment(target) {
      const endpointAddress = extractCurvePoolEndpoint(target);
      if (!endpointAddress) return null;
      const policy = getCurveCryptoSwapReviewedPolicy(target.chain, endpointAddress);
      return policy ? { kind: "curve-cryptoswap", config: { ...policy, endpointAddress: policy.poolAddress } } : null;
    },
    resolveProfileDeployment(profile) {
      return getCurveCryptoSwapReviewedPolicy(profile.chain, profile.executionEndpoint.address);
    },
    isScoreEligible: () => true,
    // Reviewed CryptoSwap policies have no shadow mode.
    isInShadowLane: () => false,
    async verify({ deployment, blockNumber, blockHash, chainRpcs, signal, rpcBudget }) {
      if (deployment.kind !== "curve-cryptoswap") throw new TypeError("Curve CryptoSwap deployment kind mismatch");
      const verified = await verifyCurveCryptoSwapDeployment({
        policy: deployment.config, blockNumber, blockHash: blockHash!, chainRpcs, signal, rpcBudget,
      });
      return verified.ok
        ? { ok: true, patch: { endpointCodeHash: verified.codeHash, curveRuntimeEvidence: verified.runtimeEvidence } }
        : verified;
    },
    isReadyForQuote: () => true,
    quote: createMeasuredQuoteRunner(
      ({ state, inputUsd }) => ({
        target: state.target,
        inputUsd,
        blockNumber: state.blockNumber!,
        blockHash: state.blockHash!,
        endpointAddress: state.deployment!.config.endpointAddress,
        runtimeEvidence: state.curveRuntimeEvidence ?? undefined,
      }),
      (input, requests) => quoteCurveCryptoSwapRequests({
        requests, chainRpcs: input.chainRpcs, signal: input.signal, rpcBudget: input.rpcBudget,
      }),
    ),
    validateProfile: validateCurveCryptoSwapProfileProof,
    toProfileProofs: () => ({}),
  },
  "curve-stableswap": {
    kind: "curve-stableswap",
    hasAdapterOwnedSourceHeader: true,
    requiresProtocolMatchInLane: false,
    resolveTargetDeployment(target) {
      const endpointAddress = extractCurvePoolEndpoint(target);
      if (!endpointAddress) return null;
      const policy = getCurveStableSwapPolicy(target.chain, endpointAddress);
      return policy?.scoreEligible && policy.mode === "active"
        ? { kind: "curve-stableswap", config: { ...policy, endpointAddress: policy.poolAddress } }
        : null;
    },
    resolveProfileDeployment(profile) {
      return getCurveStableSwapPolicy(profile.chain, profile.executionEndpoint.address);
    },
    isScoreEligible(_target, deployment) {
      return deployment.kind === "curve-stableswap" && deployment.config.mode === "active" && deployment.config.scoreEligible === true;
    },
    isInShadowLane(_target, deployment) {
      return deployment.kind === "curve-stableswap" && (deployment.config.mode as string) === "shadow";
    },
    async verify({ deployment, blockNumber, nowSec, chainRpcs, signal, rpcBudget }) {
      if (deployment.kind !== "curve-stableswap") throw new TypeError("Curve StableSwap deployment kind mismatch");
      const verified = await verifyCurveStableSwapDeployment({
        policy: deployment.config, blockNumber, nowSec, chainRpcs, signal, rpcBudget,
      });
      return verified.ok
        ? {
            ok: true,
            patch: {
              endpointCodeHash: verified.codeHash,
              blockObservedAt: verified.blockTimestamp,
              blockHash: verified.blockHash,
              curveStableSwapRuntimeEvidence: verified.runtimeEvidence,
              registryBindingProof: verified.registryBindingProof,
            },
          }
        : verified;
    },
    isReadyForQuote: (state) => state.registryBindingProof != null,
    quote: createCurveEvidenceQuoteRunner(
      (state) => state.curveStableSwapRuntimeEvidence,
      quoteCurveStableSwapRequests,
    ),
    validateProfile: validateCurveStableSwapProfileProof,
    toProfileProofs: (state) => (state.registryBindingProof ? { registryBindingProof: state.registryBindingProof } : {}),
  },
  "curve-stableswap-ng": {
    kind: "curve-stableswap-ng",
    hasAdapterOwnedSourceHeader: true,
    requiresProtocolMatchInLane: false,
    resolveTargetDeployment(target) {
      const endpointAddress = extractCurvePoolEndpoint(target);
      if (!endpointAddress) return null;
      const policy = getCurveStableSwapNgPolicy(target.chain, endpointAddress);
      return policy ? { kind: "curve-stableswap-ng", config: { ...policy, endpointAddress: policy.poolAddress } } : null;
    },
    resolveProfileDeployment(profile) {
      return getCurveStableSwapNgPolicy(profile.chain, profile.executionEndpoint.address);
    },
    isScoreEligible(_target, deployment) {
      return deployment.kind === "curve-stableswap-ng" && deployment.config.mode === "active" && deployment.config.scoreEligible === true;
    },
    isInShadowLane(_target, deployment) {
      return deployment.kind === "curve-stableswap-ng" && deployment.config.mode === "shadow";
    },
    async verify({ deployment, nowSec, chainRpcs, signal, rpcBudget }) {
      if (deployment.kind !== "curve-stableswap-ng") throw new TypeError("Curve StableSwap-NG deployment kind mismatch");
      const verified = await verifyCurveStableSwapNgDeployment({
        policy: deployment.config, nowSec, chainRpcs, signal, rpcBudget,
      });
      return verified.ok
        ? {
            ok: true,
            patch: {
              blockNumber: verified.blockNumber,
              blockHash: canonicalEvmHash(verified.factoryBindingProof.blockHash),
              endpointCodeHash: verified.codeHash,
              blockObservedAt: verified.blockTimestamp,
              curveStableSwapNgRuntimeEvidence: verified.runtimeEvidence,
              stableSwapNgFactoryBindingProof: verified.factoryBindingProof,
            },
          }
        : verified;
    },
    isReadyForQuote: (state) => state.stableSwapNgFactoryBindingProof != null,
    quote: createCurveEvidenceQuoteRunner(
      (state) => state.curveStableSwapNgRuntimeEvidence,
      quoteCurveStableSwapNgRequests,
    ),
    validateProfile: validateCurveStableSwapNgProfileProof,
    toProfileProofs: (state) =>
      (state.stableSwapNgFactoryBindingProof
        ? { stableSwapNgFactoryBindingProof: state.stableSwapNgFactoryBindingProof }
        : {}),
  },
  "curve-composite": {
    kind: "curve-composite",
    hasAdapterOwnedSourceHeader: true,
    requiresProtocolMatchInLane: false,
    resolveTargetDeployment(target) {
      const endpointAddress = extractCurvePoolEndpoint(target);
      if (!endpointAddress) return null;
      const policy = getCurveCompositePolicy(target.chain, endpointAddress);
      return policy ? { kind: "curve-composite", config: { ...policy, endpointAddress: policy.poolAddress } } : null;
    },
    resolveProfileDeployment(profile) {
      return getCurveCompositePolicy(profile.chain, profile.executionEndpoint.address);
    },
    isScoreEligible(target, deployment) {
      return (
        deployment.kind === "curve-composite" &&
        matchesCurveCompositeTarget(target) &&
        deployment.config.mode === "active" &&
        deployment.config.scoreEligible === true
      );
    },
    isInShadowLane(_target, deployment) {
      return deployment.kind === "curve-composite" && deployment.config.mode === "shadow";
    },
    async verify({ deployment, nowSec, chainRpcs, signal, rpcBudget }) {
      if (deployment.kind !== "curve-composite") throw new TypeError("Curve composite deployment kind mismatch");
      const verified = await verifyCurveCompositeDeployment({
        policy: deployment.config, nowSec, chainRpcs, signal, rpcBudget,
      });
      return verified.ok
        ? {
            ok: true,
            patch: {
              blockNumber: verified.blockNumber,
              blockHash: canonicalEvmHash(verified.proof.blockHash),
              endpointCodeHash: verified.codeHash,
              blockObservedAt: verified.blockTimestamp,
              curveCompositeRuntimeEvidence: verified.runtimeEvidence,
              curveCompositeProof: verified.proof,
            },
          }
        : verified;
    },
    isReadyForQuote: (state) => state.curveCompositeProof != null,
    quote: createCurveEvidenceQuoteRunner(
      (state) => state.curveCompositeRuntimeEvidence,
      quoteCurveCompositeRequests,
    ),
    validateProfile: validateCurveCompositeProfileProof,
    toProfileProofs: (state) => (state.curveCompositeProof ? { curveCompositeProof: state.curveCompositeProof } : {}),
  },
};

export function getMeasuredExecutionAdapterByProfileId(adapterProfileId: string): MeasuredExecutionAdapter | null {
  const registration = getDexExecutionCapabilityRegistration(adapterProfileId);
  if (!registration) return null;
  const kind = ADAPTER_KIND_BY_ADAPTER_ID[registration.adapterId];
  return kind ? MEASURED_EXECUTION_ADAPTER_REGISTRY[kind] : null;
}
