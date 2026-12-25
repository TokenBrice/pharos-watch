import {
  getDexMeasuredExecutionProbeNotionals,
  validateDexMeasuredExecutionProfile,
  DEX_MEASURED_FRESHNESS_MAX_SEC,
  type DexMeasuredExecutionPoolBindingProof,
  type DexMeasuredExecutionRegistryBindingProof,
  type DexMeasuredExecutionStableSwapNgFactoryBindingProof,
  type DexMeasuredExecutionCurveCompositeProof,
  type DexMeasuredExecutionFluidDexPoolProof,
  type DexMeasuredExecutionTarget,
  type DexMeasuredExecutionUniswapV4PoolProof,
} from "@shared/types/measured-execution";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import { throwIfAborted } from "../../lib/abort";
import type { CronProgressReporter, CronResult } from "../../lib/cron-logger";
import { createCronResult } from "../../lib/cron-result";
import { fetchEvmBlockHeader, fetchEvmBlockNumber } from "../../lib/evm-rpc";
import { assessFreshnessTimestamp } from "../../lib/api-freshness-age";
import { toErrorMessage } from "@shared/lib/error-utils";
import { canonicalExitRouteAssetKey } from "@shared/types/exit-route-identity";
import { readDexSourcePaginationState, writeDexSourcePaginationState } from "../dex-liquidity/source-pagination-state";
import { mapWithConcurrency } from "../../lib/concurrency";
import {
  buildDexMeasuredQuoteGenerationId,
  buildDexShadowMeasuredQuoteGenerationId,
  loadLatestPublishedDexMeasuredTargets,
  loadLatestPublishedDexShadowMeasuredTargets,
  publishDexMeasuredQuoteGeneration,
  publishDexShadowMeasuredQuoteGeneration,
  pruneDexMeasuredExecutionGenerations,
  loadPositiveEmptyPoolQuarantines,
  DEX_MEASURED_EMPTY_POOL_REPROBE_SEC,
  type PositiveEmptyPoolProof,
  type DexMeasuredQuoteOutcome,
  type DexActiveMeasuredExecutionScheduleKey,
} from "./persistence";
import {
  buildDexMeasuredExecutionProfile,
  createDexMeasuredExecutionRpcBudget,
  DEX_MEASURED_EVM_REQUEST_TIMEOUT_MS,
  type DexMeasuredRawQuotePoint,
  type DexMeasuredExecutionRpcBudget,
} from "./profiles";
import { quoteQuoterV2Requests, resolveQuoterV2PoolBindings, validateQuoterV2ProfileProof } from "./quoter-v2";
import { verifyDexMeasuredExecutionDeployment } from "./registry";
import { canonicalEvmHash } from "./evm-codecs";
import { DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE, hasCurveFiatMarketValuation } from "./valuation-admission";
import {
  quoteCurveCryptoSwapRequests,
  validateCurveCryptoSwapProfileProof,
  verifyCurveCryptoSwapDeployment,
  type CurveCryptoSwapRuntimeEvidence,
} from "./curve-cryptoswap";
import {
  quoteCurveStableSwapRequests,
  validateCurveStableSwapProfileProof,
  verifyCurveStableSwapDeployment,
  type CurveStableSwapRuntimeEvidence,
} from "./curve-stableswap";
import {
  quoteCurveStableSwapNgRequests,
  validateCurveStableSwapNgProfileProof,
  verifyCurveStableSwapNgDeployment,
  type CurveStableSwapNgRuntimeEvidence,
} from "./curve-stableswap-ng";
import {
  quoteCurveCompositeRequests,
  validateCurveCompositeProfileProof,
  verifyCurveCompositeDeployment,
  type CurveCompositeRuntimeEvidence,
} from "./curve-composite";
import {
  quoteUniswapV4Requests,
  resolveUniswapV4PoolBindings,
  validateUniswapV4ProfileProof,
  verifyUniswapV4Deployment,
  type UniswapV4Deployment,
  type UniswapV4RuntimeEvidence,
} from "./uniswap-v4";
import {
  quoteFluidDexRequests,
  resolveFluidDexPoolBindings,
  validateFluidDexProfileProof,
  verifyFluidDexDeployment,
  type FluidDexDeployment,
  type FluidDexRuntimeEvidence,
} from "./fluid-dex";
import {
  MAX_ADMISSION_ROTATION_CYCLES, MAX_ACTIVE_ADMISSION_ROTATION_CYCLES,
  MAX_EXPIRING_PRIORITY_RPC_REQUESTS, MEASURED_EXECUTION_ADMISSION_RUN_METADATA,
  MEASURED_EXECUTION_ADMISSION_SOURCE_KEY, MEASURED_EXECUTION_REFINEMENT_ROUNDS,
  MEASURED_EXECUTION_RPC_REQUEST_LIMIT, SHADOW_MEASURED_EXECUTION_ADMISSION_SOURCE_KEY,
  admitTargetsWithinBudget, estimateAdmissionRotationCycles,
  estimateRemainingMeasuredQuoteRpcRequests, hasCompleteDexMeasuredQuoteProgress,
  projectMeasuredExecutionPacingStop, selectExpiringScoreBearingPriorityPacket,
  loadPublishedScoreBearingDexRoutes,
  hasAdapterOwnedDexSourceHeader,
  isDexMeasuredExecutionTargetInLane,
  isDexMeasuredExecutionTargetScoreEligible,
  resolveMeasuredExecutionCronStatus, resolveTargetDeployment, summarizeMeasuredExecutionQuoteFailures,
  type TargetDeployment,
} from "./admission";
export { isDexMeasuredExecutionTargetScoreEligible } from "./admission";

const MAX_QUOTE_CALLS = 6_400;
export const MAX_RUNTIME_MS = 8 * 60_000;
/**
 * Soft ceiling for starting further quote stages. The eight-minute hard wall
 * above still bounds in-flight work; when observed provider latency projects
 * the remaining ladder/refinement work past this deadline, the lane stops
 * early, publishes the quotes it measured, and releases the lease instead of
 * contending with the D1-heavy :10/:13/:16 lanes for the full budget.
 */
export const MAX_PACED_QUOTE_RUNTIME_MS = 5 * 60_000;

interface TargetQuoteState {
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

function markBudgetStop(states: readonly TargetQuoteState[], reason: string | null): void {
  if (!reason) return;
  for (const state of states) {
    if (!state.failedReason && !hasCompleteDexMeasuredQuoteProgress(state)) {
      state.failedReason = reason;
    }
  }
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

interface MeasuredQuoteAdapterRequest {
  state: TargetQuoteState;
  inputUsd: number;
}

interface MeasuredQuoteAdapterContext {
  requests: readonly MeasuredQuoteAdapterRequest[];
  chainRpcs: Map<string, ChainRpcConfig>;
  signal?: AbortSignal;
  rpcBudget: DexMeasuredExecutionRpcBudget;
}

type MeasuredQuoteAdapterRunner = (input: MeasuredQuoteAdapterContext) => Promise<void>;

type DeploymentVerification =
  | { ok: false; reason: string }
  | { ok: true; patch: Partial<TargetQuoteState> };

interface MeasuredQuoteAdapter {
  quote: MeasuredQuoteAdapterRunner;
  validate: (profile: Parameters<typeof validateQuoterV2ProfileProof>[0]) => string[];
  verify(input: {
    deployment: TargetDeployment;
    blockNumber: number;
    blockHash: `0x${string}` | null;
    nowSec: number;
    chainRpcs: Map<string, ChainRpcConfig>;
    signal?: AbortSignal;
    rpcBudget: DexMeasuredExecutionRpcBudget;
  }): Promise<DeploymentVerification>;
}

function applyQuoteOutcomes(
  requests: readonly MeasuredQuoteAdapterRequest[],
  outcomes: readonly { point?: DexMeasuredRawQuotePoint; failureReason?: string }[],
): void {
  for (let index = 0; index < requests.length; index += 1) {
    applyQuoteOutcome(requests[index]!.state, outcomes[index] ?? { failureReason: "quote-failed" });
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
    applyQuoteOutcomes(input.requests, outcomes);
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
      target: DexMeasuredExecutionTarget; inputUsd: number; blockNumber: number; blockHash: `0x${string}`;
      blockObservedAt: number; endpointAddress: `0x${string}`; runtimeEvidence?: TEvidence;
    }[];
    chainRpcs: Map<string, ChainRpcConfig>; signal?: AbortSignal; rpcBudget: DexMeasuredExecutionRpcBudget;
  }) => Promise<readonly QuoteOutcomeLike[]>,
): MeasuredQuoteAdapterRunner {
  return createMeasuredQuoteRunner(
    ({ state, inputUsd }) => ({
      target: state.target, inputUsd, blockNumber: state.blockNumber!, blockHash: state.blockHash!,
      blockObservedAt: state.blockObservedAt!, endpointAddress: state.deployment!.config.endpointAddress,
      runtimeEvidence: selectEvidence(state) ?? undefined,
    }),
    (input, requests) => quote({ requests, chainRpcs: input.chainRpcs, signal: input.signal, rpcBudget: input.rpcBudget }),
  );
}

/**
 * The closed measured-execution adapter set. Per-kind code only translates
 * request and proof shapes; failure and budget handling stay centralized.
 */
const DEX_EXACT_QUOTE_V1_COMPATIBILITY_RUNNERS: Readonly<
  Record<TargetDeployment["kind"], MeasuredQuoteAdapter>
> = {
  "quoter-v2": {
    validate: validateQuoterV2ProfileProof,
    quote: createSingleBlockQuoteRunner(quoteQuoterV2Requests),
    verify: async ({ deployment, blockNumber, blockHash, chainRpcs, signal, rpcBudget }) => {
      if (deployment.kind !== "quoter-v2") throw new TypeError("QuoterV2 deployment kind mismatch");
      const verified = await verifyDexMeasuredExecutionDeployment({
        deployment: deployment.config, blockNumber, blockHash: blockHash!, chainRpcs, signal, rpcBudget,
      });
      return verified.ok
        ? { ok: true, patch: { endpointCodeHash: verified.codeHash } }
        : verified;
    },
  },
  "uniswap-v4": {
    validate: validateUniswapV4ProfileProof,
    quote: createSingleBlockQuoteRunner(quoteUniswapV4Requests),
    verify: async ({ deployment, blockNumber, blockHash, chainRpcs, signal, rpcBudget }) => {
      if (deployment.kind !== "uniswap-v4") throw new TypeError("Uniswap V4 deployment kind mismatch");
      const verified = await verifyUniswapV4Deployment({
        deployment: deployment.config, blockNumber, blockHash: blockHash!, chainRpcs, signal, rpcBudget,
      });
      return verified.ok
        ? {
            ok: true,
            patch: {
              endpointCodeHash: verified.codeHash,
              uniswapV4RuntimeEvidence: verified.runtimeEvidence,
            },
          }
        : verified;
    },
  },
  "fluid-dex": {
    validate: validateFluidDexProfileProof,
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
    verify: async ({ deployment, blockNumber, blockHash, chainRpcs, signal, rpcBudget }) => {
      if (deployment.kind !== "fluid-dex") throw new TypeError("Fluid DEX deployment kind mismatch");
      const verified = await verifyFluidDexDeployment({
        deployment: deployment.config, blockNumber, blockHash: blockHash!, chainRpcs, signal, rpcBudget,
      });
      return verified.ok
        ? {
            ok: true,
            patch: {
              endpointCodeHash: verified.codeHash,
              fluidDexRuntimeEvidence: verified.runtimeEvidence,
            },
          }
        : verified;
    },
  },
  "curve-cryptoswap": {
    validate: validateCurveCryptoSwapProfileProof,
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
    verify: async ({ deployment, blockNumber, blockHash, chainRpcs, signal, rpcBudget }) => {
      if (deployment.kind !== "curve-cryptoswap") throw new TypeError("Curve CryptoSwap deployment kind mismatch");
      const verified = await verifyCurveCryptoSwapDeployment({
        policy: deployment.config, blockNumber, blockHash: blockHash!, chainRpcs, signal, rpcBudget,
      });
      return verified.ok
        ? {
            ok: true,
            patch: {
              endpointCodeHash: verified.codeHash,
              curveRuntimeEvidence: verified.runtimeEvidence,
            },
          }
        : verified;
    },
  },
  "curve-stableswap": {
    validate: validateCurveStableSwapProfileProof,
    quote: createCurveEvidenceQuoteRunner(
      (state) => state.curveStableSwapRuntimeEvidence,
      quoteCurveStableSwapRequests,
    ),
    verify: async ({ deployment, blockNumber, nowSec, chainRpcs, signal, rpcBudget }) => {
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
  },
  "curve-stableswap-ng": {
    validate: validateCurveStableSwapNgProfileProof,
    quote: createCurveEvidenceQuoteRunner(
      (state) => state.curveStableSwapNgRuntimeEvidence,
      quoteCurveStableSwapNgRequests,
    ),
    verify: async ({ deployment, nowSec, chainRpcs, signal, rpcBudget }) => {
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
  },
  "curve-composite": {
    validate: validateCurveCompositeProfileProof,
    quote: createCurveEvidenceQuoteRunner(
      (state) => state.curveCompositeRuntimeEvidence,
      quoteCurveCompositeRequests,
    ),
    verify: async ({ deployment, nowSec, chainRpcs, signal, rpcBudget }) => {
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
  },
};

async function syncDexMeasuredExecutionLane(
  db: D1Database,
  chainRpcs: Map<string, ChainRpcConfig>,
  signal?: AbortSignal,
  reportProgress?: CronProgressReporter,
  lane: "active" | "shadow" = "active",
  activeScheduleKey: DexActiveMeasuredExecutionScheduleKey = "halfHourlyMeasuredExecution",
): Promise<CronResult> {
  const startedAtMs = Date.now();
  const startedAt = Math.floor(startedAtMs / 1_000);
  const maxAdmissionRotationCycles = lane === "active"
    ? MAX_ACTIVE_ADMISSION_ROTATION_CYCLES : MAX_ADMISSION_ROTATION_CYCLES;
  const rpcBudget = createDexMeasuredExecutionRpcBudget({
    maxRequests: MEASURED_EXECUTION_RPC_REQUEST_LIMIT,
    deadlineMs: startedAtMs + MAX_RUNTIME_MS,
  });
  const targetGeneration = lane === "shadow"
    ? await loadLatestPublishedDexShadowMeasuredTargets(db, signal)
    : await loadLatestPublishedDexMeasuredTargets(db, signal);
  if (!targetGeneration || targetGeneration.targets.length === 0) {
    return createCronResult({
      status: "degraded",
      itemCount: 0,
      metadata: {
        reason: targetGeneration ? "target-generation-empty" : "target-generation-missing",
      },
      productivity: { productive: false, reason: targetGeneration ? "target-generation-empty" : "target-generation-missing" },
    });
  }
  const policyExcluded = new Set(targetGeneration.targets
    .filter((target) => !isDexMeasuredExecutionTargetInLane(target, lane))
    .map((target) => target.targetId));

  const scoreBearingRoutes = lane === "active"
    ? await loadPublishedScoreBearingDexRoutes(db, signal)
    : null;
  if (lane === "active" && scoreBearingRoutes === null) {
    return createCronResult({
      status: "degraded",
      itemCount: 0,
      metadata: {
        reason: "score-bearing-route-load-failed",
      },
      productivity: { productive: false, reason: "score-bearing-route-load-failed" },
    });
  }
  const quoteGenerationId = lane === "shadow"
    ? buildDexShadowMeasuredQuoteGenerationId(startedAt)
    : buildDexMeasuredQuoteGenerationId(startedAt);
  const uniswapV4Targets = targetGeneration.targets.filter(
    (target) => !policyExcluded.has(target.targetId) && resolveTargetDeployment(target)?.kind === "uniswap-v4",
  );
  const retainedEmpty = uniswapV4Targets.length > 0
    ? await loadPositiveEmptyPoolQuarantines(
        db,
        lane,
        uniswapV4Targets.map((target) => target.targetId),
        signal,
        new Map(uniswapV4Targets.map((target) => [target.targetId, target.stablecoinId])),
        startedAt,
      )
    : new Map<string, PositiveEmptyPoolProof>();
  const heldEmpty = new Map<string, PositiveEmptyPoolProof>();
  for (const target of targetGeneration.targets) {
    if (policyExcluded.has(target.targetId)) continue;
    const proof = retainedEmpty.get(target.targetId);
    // The proof stores the raw V4 PoolId while the target carries the
    // chain-scoped identity, so compare in the target's identity space.
    if (proof && proof.adapterProfileId === target.adapterProfileId
      && canonicalExitRouteAssetKey(target.chain, proof.emptyPoolObservation.poolId)
        === canonicalExitRouteAssetKey(target.chain, target.poolId)
      && proof.emptyPoolObservation.observedAtSec <= startedAt && startedAt < proof.reprobeEligibleAtSec) {
      heldEmpty.set(target.targetId, { ...proof, reused: true });
    }
  }
  const valuationUnavailable = new Set(targetGeneration.targets
    .filter((target) => !policyExcluded.has(target.targetId) && !heldEmpty.has(target.targetId) &&
      !hasCurveFiatMarketValuation(target, target.capturedAt, startedAt))
    .map((target) => target.targetId));
  const eligibleTargets = targetGeneration.targets.filter((target) =>
    !policyExcluded.has(target.targetId) && !heldEmpty.has(target.targetId) && !valuationUnavailable.has(target.targetId));
  const expiringPriority = lane === "active" && scoreBearingRoutes
    ? selectExpiringScoreBearingPriorityPacket(eligibleTargets, scoreBearingRoutes)
    : null;
  const priorityTargetIds = new Set(expiringPriority?.targetIds ?? []);
  const admissionState = await readDexSourcePaginationState(
    db,
    lane === "shadow" ? SHADOW_MEASURED_EXECUTION_ADMISSION_SOURCE_KEY : MEASURED_EXECUTION_ADMISSION_SOURCE_KEY,
    "sync-cl-exit-depth",
  );
  const admissionCursor = admissionState.cursor?.trim() || null;
  const admissionOptions = {
    cursor: admissionCursor,
    priorityTargetIds,
    priorityMaxEstimatedRpcRequests: MAX_EXPIRING_PRIORITY_RPC_REQUESTS,
  };
  const firstAdmission = admitTargetsWithinBudget(eligibleTargets, admissionOptions);
  const {
    admitted,
    deferred,
    oversized,
    priorityAdmitted,
    oversizedCoinIds,
    estimatedRpcRequests,
    estimatedSetupRpcRequests,
    estimatedQuoteRpcRequests,
    nextCursor,
  } = firstAdmission;
  const admissionRotationCycles = estimateAdmissionRotationCycles(eligibleTargets, admissionOptions, firstAdmission);
  const budgetDeferredCount = deferred.size - oversized.size;
  const orderedTargets = targetGeneration.targets
    .map((target, index) => ({
      target,
      index,
      priority: priorityAdmitted.has(target.targetId),
    }))
    .sort(
      (left, right) =>
        Number(right.priority) - Number(left.priority) ||
        left.index - right.index,
    )
    .map((row) => row.target);
  const states = orderedTargets.map<TargetQuoteState>((target) => ({
    target,
    deployment: resolveTargetDeployment(target),
    blockNumber: null,
    blockHash: null,
    blockObservedAt: null,
    endpointCodeHash: null,
    curveRuntimeEvidence: null,
    curveStableSwapRuntimeEvidence: null,
    curveStableSwapNgRuntimeEvidence: null,
    curveCompositeRuntimeEvidence: null,
    uniswapV4RuntimeEvidence: null,
    fluidDexRuntimeEvidence: null,
    poolBindingProof: null,
    registryBindingProof: null,
    stableSwapNgFactoryBindingProof: null,
    curveCompositeProof: null,
    uniswapV4PoolProof: null,
    fluidDexPoolProof: null,
    points: [],
    failedReason: policyExcluded.has(target.targetId) ? "current-policy-target-excluded"
      : heldEmpty.has(target.targetId) ? "pool-uninitialized-or-empty" : oversized.has(target.targetId)
      ? "admission-coin-group-oversized"
      : valuationUnavailable.has(target.targetId) ? DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE
      : deferred.has(target.targetId)
        ? "budget-deferred"
        : null,
    stopped: false,
    bracket: null,
    emptyPoolProof: heldEmpty.get(target.targetId) ?? null,
  }));
  for (const state of states) {
    if (admitted.has(state.target.targetId) && !state.deployment) {
      state.failedReason = "unsupported-deployment";
    }
  }

  const chainStates = new Map<string, TargetQuoteState[]>();
  for (const state of states) {
    if (state.failedReason || !state.deployment) continue;
    const rows = chainStates.get(state.target.chain) ?? [];
    rows.push(state);
    chainStates.set(state.target.chain, rows);
  }
  await mapWithConcurrency([...chainStates], 3, async ([chain, rows]) => {
    if (!rpcBudget.canRequestChain(chain)) {
      markBudgetStop(rows, rpcBudget.stopReason);
      return;
    }
    const blockNumber = await fetchEvmBlockNumber(chain, {
      chainRpcs,
      signal,
      timeoutMs: DEX_MEASURED_EVM_REQUEST_TIMEOUT_MS,
      deadlineMs: rpcBudget.deadlineMs,
      beforeRequest: () => rpcBudget.tryConsume(),
      maxRetries: 0,
    });
    rpcBudget.recordChainResult(chain, blockNumber != null);
    if (rpcBudget.stopReason) {
      markBudgetStop(rows, rpcBudget.stopReason);
      return;
    }
    if (blockNumber == null) {
      for (const state of rows) state.failedReason = "block-number-unavailable";
      return;
    }
    // StableSwap/composite verifiers already admit their own source headers.
    // Other adapters share one header read per chain rather than minting a
    // collection timestamp for a responsive but stale RPC head.
    let blockObservedAt: number | null = null;
    let blockHash: `0x${string}` | null = null;
    if (rows.some((state) => !hasAdapterOwnedDexSourceHeader(state.deployment!.kind))) {
      const blockHeader = await fetchEvmBlockHeader(chain, blockNumber, {
        chainRpcs,
        signal,
        timeoutMs: DEX_MEASURED_EVM_REQUEST_TIMEOUT_MS,
        deadlineMs: rpcBudget.deadlineMs,
        beforeRequest: () => rpcBudget.tryConsume(),
        minTimestampSec: Math.floor(Date.now() / 1000) - DEX_MEASURED_FRESHNESS_MAX_SEC,
        maxRetries: 0,
      });
      rpcBudget.recordChainResult(chain, blockHeader != null);
      if (rpcBudget.stopReason) {
        markBudgetStop(rows, rpcBudget.stopReason);
        return;
      }
      const sourceAge = assessFreshnessTimestamp(Math.floor(Date.now() / 1000), blockHeader?.timestamp);
      const sourceFailure = blockHeader == null ? "block-header-unavailable"
        : blockHeader.number !== blockNumber ? "block-header-mismatch"
        : !/^0x[0-9a-f]{64}$/.test(blockHeader.hash) ? "block-header-mismatch"
        : sourceAge.reason != null ? (sourceAge.reason === "future-timestamp" ? "future-pinned-block" : "block-header-unavailable")
        : sourceAge.ageSeconds > DEX_MEASURED_FRESHNESS_MAX_SEC ? "stale-pinned-block" : null;
      if (sourceFailure != null || blockHeader == null) {
        for (const state of rows) state.failedReason = sourceFailure ?? "block-header-unavailable";
        return;
      }
      blockObservedAt = blockHeader.timestamp;
      blockHash = blockHeader.hash;
    }
    for (const state of rows) {
      state.blockNumber = blockNumber;
      state.blockHash = blockHash;
      state.blockObservedAt = blockObservedAt;
    }

    const deploymentGroups = new Map<string, TargetQuoteState[]>();
    for (const state of rows) {
      if (blockObservedAt != null && !hasCurveFiatMarketValuation(state.target, state.target.capturedAt, blockObservedAt)) {
        state.failedReason = DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE;
        valuationUnavailable.add(state.target.targetId);
        continue;
      }
      const config = state.deployment!.config;
      const key = `${state.deployment!.kind}:${config.endpointAddress}`;
      const group = deploymentGroups.get(key) ?? [];
      group.push(state);
      deploymentGroups.set(key, group);
    }
    for (const deploymentRows of deploymentGroups.values()) {
      throwIfAborted(signal);
      const deployment = deploymentRows[0]!.deployment!;
      const verified = await DEX_EXACT_QUOTE_V1_COMPATIBILITY_RUNNERS[deployment.kind].verify({
        deployment,
        blockNumber,
        blockHash,
        nowSec: Math.floor(Date.now() / 1_000),
        chainRpcs,
        signal,
        rpcBudget,
      });
      if (!verified.ok) {
        if (rpcBudget.stopReason) markBudgetStop(deploymentRows, rpcBudget.stopReason);
        else for (const state of deploymentRows) state.failedReason = verified.reason;
        continue;
      }
      for (const state of deploymentRows) Object.assign(state, verified.patch);
      if (rpcBudget.stopReason) {
        markBudgetStop(deploymentRows, rpcBudget.stopReason);
        break;
      }
    }
  });
  markBudgetStop(states, rpcBudget.stopReason);

  const uniswapV4StatesByChain = new Map<string, TargetQuoteState[]>();
  for (const state of states) {
    if (
      state.failedReason ||
      state.deployment?.kind !== "uniswap-v4" ||
      state.blockNumber == null ||
      !state.endpointCodeHash ||
      !state.uniswapV4RuntimeEvidence
    ) {
      continue;
    }
    const rows = uniswapV4StatesByChain.get(state.target.chain) ?? [];
    rows.push(state);
    uniswapV4StatesByChain.set(state.target.chain, rows);
  }
  await mapWithConcurrency([...uniswapV4StatesByChain.values()], 3, async (rows) => {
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
          adapterProfileId: state.target.adapterProfileId, targetId: state.target.targetId,
          emptyPoolObservation: {
            observedAtSec: state.blockObservedAt!, sourceQuoteGenerationId: quoteGenerationId,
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
  markBudgetStop(states, rpcBudget.stopReason);

  const fluidDexStatesByChain = new Map<string, TargetQuoteState[]>();
  for (const state of states) {
    if (
      state.failedReason ||
      state.deployment?.kind !== "fluid-dex" ||
      state.blockNumber == null ||
      !state.endpointCodeHash ||
      !state.fluidDexRuntimeEvidence
    ) {
      continue;
    }
    const rows = fluidDexStatesByChain.get(state.target.chain) ?? [];
    rows.push(state);
    fluidDexStatesByChain.set(state.target.chain, rows);
  }
  await mapWithConcurrency([...fluidDexStatesByChain.values()], 3, async (rows) => {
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
  markBudgetStop(states, rpcBudget.stopReason);

  const quoterStatesByChain = new Map<string, TargetQuoteState[]>();
  for (const state of states) {
    if (
      state.failedReason ||
      state.deployment?.kind !== "quoter-v2" ||
      state.blockNumber == null ||
      !state.endpointCodeHash
    )
      continue;
    const rows = quoterStatesByChain.get(state.target.chain) ?? [];
    rows.push(state);
    quoterStatesByChain.set(state.target.chain, rows);
  }
  await mapWithConcurrency([...quoterStatesByChain.values()], 3, async (rows) => {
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
  markBudgetStop(states, rpcBudget.stopReason);

  let quoteCallCount = 0;
  const runStage = async (
    requests: Array<{ state: TargetQuoteState; inputUsd: number }>,
  ): Promise<{ requests: number; elapsedMs: number }> => {
    if (rpcBudget.stopReason) {
      markBudgetStop(states, rpcBudget.stopReason);
      return { requests: 0, elapsedMs: 0 };
    }
    const runnable = requests.filter(
      ({ state }) =>
        !state.failedReason &&
        state.deployment != null &&
        state.blockNumber != null &&
        state.endpointCodeHash != null &&
        (state.deployment.kind !== "quoter-v2" || state.poolBindingProof != null) &&
        (state.deployment.kind !== "uniswap-v4" || state.uniswapV4PoolProof != null) &&
        (state.deployment.kind !== "fluid-dex" || state.fluidDexPoolProof != null) &&
        (state.deployment.kind !== "curve-stableswap" || state.registryBindingProof != null) &&
        (
          state.deployment.kind !== "curve-stableswap-ng" ||
          state.stableSwapNgFactoryBindingProof != null
        ) &&
        (
          state.deployment.kind !== "curve-composite" ||
          state.curveCompositeProof != null
        ),
    );
    if (runnable.length === 0) return { requests: 0, elapsedMs: 0 };
    if (quoteCallCount + runnable.length > MAX_QUOTE_CALLS) {
      for (const { state } of runnable) state.failedReason = "quote-call-budget-exhausted";
      return { requests: 0, elapsedMs: 0 };
    }
    quoteCallCount += runnable.length;
    const stageStartRequests = rpcBudget.requestsUsed;
    const stageStartedAtMs = Date.now();

    const byChain = new Map<string, typeof runnable>();
    for (const request of runnable) {
      const rows = byChain.get(request.state.target.chain) ?? [];
      rows.push(request);
      byChain.set(request.state.target.chain, rows);
    }
    await mapWithConcurrency([...byChain.values()], 3, async (chainRequests) => {
      const byAdapter = new Map<TargetDeployment["kind"], typeof chainRequests>();
      for (const request of chainRequests) {
        const kind = request.state.deployment!.kind;
        const rows = byAdapter.get(kind) ?? [];
        rows.push(request);
        byAdapter.set(kind, rows);
      }
      for (const [kind, adapterRequests] of byAdapter) {
        throwIfAborted(signal);
        await DEX_EXACT_QUOTE_V1_COMPATIBILITY_RUNNERS[kind].quote({
          requests: adapterRequests,
          chainRpcs,
          signal,
          rpcBudget,
        });
        if (rpcBudget.isChainCircuitOpen(adapterRequests[0]!.state.target.chain)) {
          for (const { state } of adapterRequests) state.failedReason = "chain-circuit-open";
        }
        if (rpcBudget.stopReason) break;
      }
    });
    markBudgetStop(states, rpcBudget.stopReason);
    return { requests: rpcBudget.requestsUsed - stageStartRequests, elapsedMs: Date.now() - stageStartedAtMs };
  };

  // Pacing projection: measured quote-phase throughput decides whether further
  // stages are still worth starting before the soft deadline. Stopped stages
  // keep their already-measured points; targets missing their probe ladder are
  // marked with the same runtime-deadline failure the hard wall produces.
  const pacingSoftDeadlineMs = startedAtMs + MAX_PACED_QUOTE_RUNTIME_MS;
  let observedQuoteRpcRequests = 0;
  let observedQuoteElapsedMs = 0;
  // Assigned inside shouldStopForPacing(); the cast keeps TypeScript from
  // narrowing the outer binding to `null` across that closure boundary.
  let pacingStop = null as {
    projectedFinishMs: number;
    remainingEstimatedRpcRequests: number;
  } | null;
  const recordQuoteStage = (stage: { requests: number; elapsedMs: number }): void => {
    if (stage.requests <= 0) return;
    observedQuoteRpcRequests += stage.requests;
    observedQuoteElapsedMs += stage.elapsedMs;
  };
  const shouldStopForPacing = (
    remainingRefinementRounds: number = MEASURED_EXECUTION_REFINEMENT_ROUNDS,
  ): boolean => {
    if (pacingStop != null || rpcBudget.stopReason != null) return pacingStop != null;
    const remainingEstimatedRpcRequests = estimateRemainingMeasuredQuoteRpcRequests(
      states.map((state) => ({
        target: state.target,
        failedReason: state.failedReason,
        stopped: state.stopped,
        points: state.points,
        bracketGapUsd: state.bracket
          ? state.bracket.upperFailingUsd - state.bracket.lowerPassingUsd
          : null,
      })),
      undefined,
      remainingRefinementRounds,
    );
    const projection = projectMeasuredExecutionPacingStop({
      nowMs: Date.now(),
      softDeadlineMs: pacingSoftDeadlineMs,
      observedQuoteRpcRequests,
      observedQuoteElapsedMs,
      remainingEstimatedRpcRequests,
    });
    if (projection.stop && projection.projectedFinishMs != null) {
      pacingStop = {
        projectedFinishMs: projection.projectedFinishMs,
        remainingEstimatedRpcRequests,
      };
      markBudgetStop(states, "runtime-deadline-exceeded");
    }
    return projection.stop;
  };

  recordQuoteStage(await runStage(states.map((state) => ({ state, inputUsd: 1_000 }))));
  for (const notional of [100_000, 1_000_000, 10_000_000, 25_000_000]) {
    throwIfAborted(signal);
    if (shouldStopForPacing()) break;
    recordQuoteStage(
      await runStage(
        states
          .filter(
            (state) =>
              !state.failedReason &&
              !state.stopped &&
              getDexMeasuredExecutionProbeNotionals(state.target.retainedTvlUsd).includes(notional),
          )
          .map((state) => ({ state, inputUsd: notional })),
      ),
    );
  }
  for (let round = 0; round < MEASURED_EXECUTION_REFINEMENT_ROUNDS; round++) {
    throwIfAborted(signal);
    if (shouldStopForPacing(MEASURED_EXECUTION_REFINEMENT_ROUNDS - round)) break;
    recordQuoteStage(
      await runStage(
        states.flatMap((state) => {
          if (state.failedReason || !state.bracket) return [];
          if (state.bracket.upperFailingUsd - state.bracket.lowerPassingUsd <= 0.02) return [];
          return [
            {
              state,
              inputUsd: (state.bracket.lowerPassingUsd + state.bracket.upperFailingUsd) / 2,
            },
          ];
        }),
      ),
    );
    for (const state of states) {
      if (!state.bracket || state.failedReason) continue;
      const latest = state.points[state.points.length - 1];
      if (!latest) continue;
      if (latest.passesCostBound) state.bracket.lowerPassingUsd = latest.inputUsd;
      else state.bracket.upperFailingUsd = latest.inputUsd;
    }
  }

  const publishedAt = Math.floor(Date.now() / 1_000);
  const outcomes: DexMeasuredQuoteOutcome[] = states.map((state) => {
    if (
      state.failedReason ||
      !state.deployment ||
      state.blockNumber == null ||
      state.blockHash == null ||
      state.blockObservedAt == null ||
      !state.endpointCodeHash
    ) {
      return {
        target: state.target,
        status: "failed",
        failureReason: state.failedReason ?? "deployment-unavailable",
        rawPayload: state.emptyPoolProof ?? { adapterProfileId: state.target.adapterProfileId, targetId: state.target.targetId },
        observedThisRun: !policyExcluded.has(state.target.targetId) && state.emptyPoolProof?.reused !== true,
      };
    }
    try {
      const profile = buildDexMeasuredExecutionProfile({
        target: state.target,
        targetGenerationId: targetGeneration.generationId,
        quoteGenerationId,
        quotedAt: state.blockObservedAt,
        blockNumber: state.blockNumber,
        blockHash: state.blockHash,
        endpointAddress: state.deployment.config.endpointAddress,
        endpointCodeHash: state.endpointCodeHash,
        ...(state.poolBindingProof ? { poolBindingProof: state.poolBindingProof } : {}),
        ...(state.registryBindingProof ? { registryBindingProof: state.registryBindingProof } : {}),
        ...(state.stableSwapNgFactoryBindingProof
          ? { stableSwapNgFactoryBindingProof: state.stableSwapNgFactoryBindingProof }
          : {}),
        ...(state.curveCompositeProof
          ? { curveCompositeProof: state.curveCompositeProof }
          : {}),
        ...(state.uniswapV4PoolProof
          ? { uniswapV4PoolProof: state.uniswapV4PoolProof }
          : {}),
        ...(state.fluidDexPoolProof
          ? { fluidDexPoolProof: state.fluidDexPoolProof }
          : {}),
        points: state.points,
      });
      const genericIssues = validateDexMeasuredExecutionProfile({
        profile,
        quotedTarget: state.target,
        currentTarget: state.target,
        expectedTargetGenerationId: targetGeneration.generationId,
        expectedQuoteGenerationId: quoteGenerationId,
        nowSec: publishedAt,
      });
      const adapterIssues = DEX_EXACT_QUOTE_V1_COMPATIBILITY_RUNNERS[state.deployment.kind].validate(profile);
      if (genericIssues.length > 0 || adapterIssues.length > 0) {
        throw new Error([...genericIssues, ...adapterIssues].join(","));
      }
      return {
        target: state.target,
        status: "measured",
        profile,
      };
    } catch (error) {
      return {
        target: state.target,
        status: "failed",
        failureReason: `profile-validation:${toErrorMessage(error)}`,
        rawPayload: {
          adapterProfileId: state.target.adapterProfileId,
          targetId: state.target.targetId,
          points: state.points,
        },
      };
    }
  });

  // Exclude unobserved and valuation-unavailable targets from chain starvation counts.
  // The freshness sentinel compares two consecutive generations.
  const chains: Record<string, {
    scoreEligibleTargets: number;
    measured: number;
    failed: number;
    deferred: number;
  }> = {};
  for (const outcome of outcomes) {
    if (outcome.observedThisRun === false) continue;
    if (!isDexMeasuredExecutionTargetScoreEligible(outcome.target) || valuationUnavailable.has(outcome.target.targetId)) continue;
    const summary = chains[outcome.target.chain] ??= {
      scoreEligibleTargets: 0,
      measured: 0,
      failed: 0,
      deferred: 0,
    };
    summary.scoreEligibleTargets += 1;
    if (outcome.status === "measured") summary.measured += 1;
    else if (outcome.failureReason === "budget-deferred") summary.deferred += 1;
    else summary.failed += 1;
  }

  await reportProgress?.({
    stage: "quote-publication",
    message: "Publishing measured DEX execution quotes",
    itemsDone: outcomes.length,
    itemsTotal: targetGeneration.targets.length,
    metadata: { quoteCallCount, rpcRequestCount: rpcBudget.requestsUsed },
  });
  const publication = await (lane === "shadow"
    ? publishDexShadowMeasuredQuoteGeneration({
        db,
        targetGeneration,
        outcomes,
        quotedAt: publishedAt,
        generationId: quoteGenerationId,
        signal,
      })
    : publishDexMeasuredQuoteGeneration({
        db,
        targetGeneration,
        outcomes,
        quotedAt: publishedAt,
        generationId: quoteGenerationId,
        producerScheduleKey: activeScheduleKey,
        signal,
      }));
  let cursorWriteStatus: "not-needed" | "written" | "write-failed" = "not-needed";
  if (budgetDeferredCount > 0 && nextCursor) {
    const cursorWrite = await writeDexSourcePaginationState({
      db,
      sourceKey: lane === "shadow"
        ? SHADOW_MEASURED_EXECUTION_ADMISSION_SOURCE_KEY
        : MEASURED_EXECUTION_ADMISSION_SOURCE_KEY,
      cursor: nextCursor,
      cycleStartedAt: admissionState.cycleStartedAt ?? startedAt,
      nowSec: publishedAt,
      completed: false,
      pagesFetched: admitted.size,
      diagnostics: [`deferred-targets:${deferred.size}`, `target-generation:${targetGeneration.generationId}`],
      job: "sync-cl-exit-depth",
    });
    cursorWriteStatus = cursorWrite.written ? "written" : "write-failed";
  }
  const retention = await pruneDexMeasuredExecutionGenerations(db, publishedAt, signal);
  const failureSummary = summarizeMeasuredExecutionQuoteFailures(outcomes, oversized);
  const metadata = {
    lane,
    targetGenerationId: targetGeneration.generationId,
    quoteGenerationId: publication.generationId,
    targetCount: targetGeneration.targets.length,
    policyExcludedTargetCount: policyExcluded.size,
    measuredCount: publication.measuredCount,
    failedCount: publication.failedCount,
    attemptedFailureCount: failureSummary.attemptedFailureCount,
    scoreEligibleAttemptedFailureCount: failureSummary.scoreEligibleAttemptedFailureCount,
    scoreEligibleDiagnosticFailureCount: failureSummary.scoreEligibleDiagnosticFailureCount,
    scoreEligibleBlockingFailureCount: failureSummary.scoreEligibleBlockingFailureCount,
    diagnosticAttemptedFailureCount: failureSummary.diagnosticAttemptedFailureCount,
    positiveEmptyPoolCount: failureSummary.positiveEmptyPoolCount,
    quarantinedEmptyPoolCount: heldEmpty.size,
    ...(failureSummary.positiveEmptyPoolCount > 0 ? { quality: { reason: "pool-uninitialized-or-empty" } } : {}),
    deferredCount: deferred.size,
    budgetDeferredCount,
    admissionEstimatedRpcRequests: estimatedRpcRequests,
    admissionSetupEstimatedRpcRequests: estimatedSetupRpcRequests,
    admissionQuoteEstimatedRpcRequests: estimatedQuoteRpcRequests,
    ...MEASURED_EXECUTION_ADMISSION_RUN_METADATA,
    expiringPriorityTargetIds: [...priorityAdmitted].sort(),
    expiringPriorityObservedAtSec: expiringPriority?.observedAtSec ?? null,
    expiringPriorityExpiresAtSec: expiringPriority?.expiresAtSec ?? null,
    expiringPriorityEstimatedRpcRequests:
      expiringPriority?.estimatedRpcRequests ?? 0,
    expiringPriorityRpcRequestLimit:
      MAX_EXPIRING_PRIORITY_RPC_REQUESTS,
    admissionRotationCycles,
    maxAdmissionRotationCycles,
    admissionCursor,
    nextAdmissionCursor: nextCursor,
    cursorWriteStatus,
    oversizedCoinIds,
    degradedReasons: [
      ...(failureSummary.scoreEligibleBlockingFailureCount > 0 ? ["quote-failures"] : []),
      ...(oversizedCoinIds.length > 0 ? ["admission-coin-group-oversized"] : []),
      ...(cursorWriteStatus === "write-failed" ? ["admission-cursor-write-failed"] : []),
      ...(budgetDeferredCount > 0 && cursorWriteStatus !== "written"
        ? ["admission-cursor-not-persisted"]
        : []),
      ...(admissionRotationCycles === null || admissionRotationCycles > maxAdmissionRotationCycles
        ? ["admission-rotation-exceeds-freshness"]
        : []),
      ...(retention.error ? ["retention-cleanup-failed"] : []),
    ],
    reason: retention.error ? "retention-cleanup-failed"
      : failureSummary.scoreEligibleBlockingFailureCount > 0 ? "quote-failures"
        : oversizedCoinIds.length > 0 ? "admission-coin-group-oversized"
        : cursorWriteStatus === "write-failed" ? "admission-cursor-write-failed"
          : budgetDeferredCount > 0 && cursorWriteStatus !== "written" ? "admission-cursor-not-persisted"
            : admissionRotationCycles === null || admissionRotationCycles > maxAdmissionRotationCycles
              ? "admission-rotation-exceeds-freshness" : undefined,
    quoteCallCount,
    rpcRequestCount: rpcBudget.requestsUsed,
    runtimeBudgetStopReason: rpcBudget.stopReason,
    ...(pacingStop
      ? {
          pacingStop: {
            softDeadlineMs: pacingSoftDeadlineMs,
            projectedFinishMs: pacingStop.projectedFinishMs,
            remainingEstimatedRpcRequests: pacingStop.remainingEstimatedRpcRequests,
            observedQuoteRpcRequests,
            observedQuoteElapsedMs,
          },
        }
      : {}),
    openChainCircuits: rpcBudget.openChains,
    retention,
    chains,
    failuresByReason: outcomes.reduce<Record<string, number>>((counts, outcome) => {
      if (outcome.status === "failed") {
        const reason = outcome.failureReason ?? "unknown";
        counts[reason] = (counts[reason] ?? 0) + 1;
      }
      return counts;
    }, {}),
  };
  return {
    status: retention.error
      ? "degraded"
      : resolveMeasuredExecutionCronStatus({
          attemptedFailureCount: failureSummary.scoreEligibleBlockingFailureCount,
          deferredCount: budgetDeferredCount,
          oversizedCoinCount: oversizedCoinIds.length,
          admissionRotationCycles,
          maxAdmissionRotationCycles,
          cursorWriteStatus,
        }),
    itemCount: publication.measuredCount,
    metadata: JSON.stringify(metadata),
    productivity: {
      productive: publication.measuredCount > 0,
      reason: publication.measuredCount > 0 ? "published-measured-execution" : "no-measured-execution",
    },
  };
}

export async function syncDexMeasuredExecution(
  db: D1Database,
  chainRpcs: Map<string, ChainRpcConfig>,
  signal?: AbortSignal,
  reportProgress?: CronProgressReporter,
  scheduleKey: DexActiveMeasuredExecutionScheduleKey = "halfHourlyMeasuredExecution",
): Promise<CronResult> {
  return syncDexMeasuredExecutionLane(db, chainRpcs, signal, reportProgress, "active", scheduleKey);
}

export async function syncDexShadowMeasuredExecution(
  db: D1Database,
  chainRpcs: Map<string, ChainRpcConfig>,
  signal?: AbortSignal,
  reportProgress?: CronProgressReporter,
): Promise<CronResult> {
  return syncDexMeasuredExecutionLane(db, chainRpcs, signal, reportProgress, "shadow");
}
