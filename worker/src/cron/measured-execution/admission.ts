import { getDexMeasuredExecutionFreshnessMaxSec,
  DEX_EXACT_QUOTE_ADAPTER_IDS, getDexMeasuredExecutionProbeNotionals, type DexMeasuredExecutionTarget } from "@shared/types/measured-execution";
import {
  getDexExecutionCapabilityRegistration,
  isDexExecutionProfileAdmittedForScoring,
} from "@shared/lib/p4-exit-route-capability-policy";
import { DexExitRouteObservationsSchema, type DexExitRouteObservation } from "@shared/types/exit-route";
import { canonicalExitRouteAssetKey, canonicalExitRouteChain, canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import { rethrowIfAborted, throwIfAborted } from "../../lib/abort";
import { DEX_LIQUIDITY_PUBLISHED_ROW_FILTER } from "../../lib/dex-liquidity";
import { parseJsonObject } from "../../lib/json-parse";
import { logWorkerEvent } from "../../lib/structured-log";
import { rotateFromCursor } from "../shared/cursor-rotation";
import { runWithOverloadRetry } from "../../lib/d1-overload-retry";
import { readPositiveEmptyPoolProof, type DexMeasuredQuoteOutcome } from "./persistence";
import type { DexMeasuredRawQuotePoint } from "./profiles";
import {
  getDexMeasuredExecutionDeployment,
  isDexMeasuredExecutionDeploymentScoreEligible,
  type DexMeasuredExecutionDeployment,
} from "./registry";
import { getCurveCryptoSwapReviewedPolicy, type CurveCryptoSwapPoolPolicy } from "./curve-cryptoswap";
import { CURVE_STABLESWAP_ADAPTER_PROFILE_ID, getCurveStableSwapPolicy, type CurveStableSwapPoolPolicy } from "./curve-stableswap";
import { getCurveStableSwapNgPolicy, type CurveStableSwapNgPoolPolicy } from "./curve-stableswap-ng";
import { getCurveCompositePolicy, matchesCurveCompositeTarget, type CurveCompositePoolPolicy } from "@shared/lib/curve-composite-policies";
import { getUniswapV4Deployment, type UniswapV4Deployment } from "./uniswap-v4";
import { getFluidDexDeployment, type FluidDexDeployment } from "./fluid-dex";
import { DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE } from "./valuation-admission";

export const MEASURED_EXECUTION_RPC_REQUEST_LIMIT = 1_300;
const RPC_ADMISSION_FRAGMENTATION_HEADROOM = 80;
const MAX_ADMISSION_RPC_REQUESTS = MEASURED_EXECUTION_RPC_REQUEST_LIMIT - RPC_ADMISSION_FRAGMENTATION_HEADROOM;
export const CONSERVATIVE_MULTICALL_BATCH_SIZE = 8;
export const MAX_ADMISSION_ROTATION_CYCLES = 2;
// Four interleaved active opportunities retain the original one-hour rotation
// ceiling without increasing any per-invocation resource budget.
export const MAX_ACTIVE_ADMISSION_ROTATION_CYCLES = 4;
export const MAX_EXPIRING_PRIORITY_RPC_REQUESTS = 20;
export const MEASURED_EXECUTION_ADMISSION_RUN_METADATA = {
  admissionRpcRequestLimit: MAX_ADMISSION_RPC_REQUESTS,
  admissionFragmentationReserveRpcRequests: RPC_ADMISSION_FRAGMENTATION_HEADROOM,
  admissionRpcHardLimit: MEASURED_EXECUTION_RPC_REQUEST_LIMIT,
} as const;
export const MEASURED_EXECUTION_REFINEMENT_ROUNDS = 3;
export const MEASURED_EXECUTION_ADMISSION_SOURCE_KEY = "measured-execution:quote-admission";
export const SHADOW_MEASURED_EXECUTION_ADMISSION_SOURCE_KEY = "measured-execution:shadow-quote-admission";

/**
 * Minimum observed quote requests before the pacing projection trusts its
 * measured request rate; below this sample the lane keeps following the hard
 * eight-minute runtime wall alone.
 */
export const MIN_MEASURED_EXECUTION_PACING_SAMPLES = 20;

/** Structural slice of a lane quote state the remaining-work estimate reads. */
export interface MeasuredQuotePacingState {
  target: Pick<DexMeasuredExecutionTarget, "retainedTvlUsd">;
  failedReason: string | null;
  stopped: boolean;
  points: ReadonlyArray<{ inputUsd: number }>;
  /** `upperFailingUsd - lowerPassingUsd` while a refinement bracket is still open. */
  bracketGapUsd: number | null;
}

/** Remaining quote RPC requests a lane still owes, in conservative multicall batches. */
export function estimateRemainingMeasuredQuoteRpcRequests(
  states: readonly MeasuredQuotePacingState[],
  multicallBatchSize: number = CONSERVATIVE_MULTICALL_BATCH_SIZE,
  remainingRefinementRounds: number = MEASURED_EXECUTION_REFINEMENT_ROUNDS,
): number {
  const refinementRounds = Math.max(0, remainingRefinementRounds);
  let remainingQuoteCalls = 0;
  for (const state of states) {
    if (state.failedReason) continue;
    if (!state.stopped) {
      for (const notional of getDexMeasuredExecutionProbeNotionals(state.target.retainedTvlUsd)) {
        if (!state.points.some((point) => Math.abs(point.inputUsd - notional) <= 0.02)) {
          remainingQuoteCalls++;
        }
      }
    }
    if (refinementRounds > 0 && state.bracketGapUsd != null && state.bracketGapUsd > 0.02) {
      remainingQuoteCalls += refinementRounds;
    }
  }
  return Math.ceil(remainingQuoteCalls / multicallBatchSize);
}

export interface MeasuredExecutionPacingProjectionInput {
  nowMs: number;
  softDeadlineMs: number;
  observedQuoteRpcRequests: number;
  observedQuoteElapsedMs: number;
  remainingEstimatedRpcRequests: number;
}

export interface MeasuredExecutionPacingProjection {
  stop: boolean;
  projectedFinishMs: number | null;
}

/**
 * Projects whether the observed provider request rate can still finish the
 * remaining quote work before the soft pacing deadline. The hard runtime wall
 * stays authoritative for in-flight stages; this only decides whether the lane
 * should stop starting further stages, so a slow provider degrades to a partial
 * generation instead of holding the lease, the heartbeat writes, and the slot
 * for the full runtime budget while D1-heavy lanes contend.
 */
export function projectMeasuredExecutionPacingStop(
  input: MeasuredExecutionPacingProjectionInput,
): MeasuredExecutionPacingProjection {
  if (input.remainingEstimatedRpcRequests <= 0) {
    return { stop: false, projectedFinishMs: null };
  }
  if (
    input.observedQuoteRpcRequests < MIN_MEASURED_EXECUTION_PACING_SAMPLES ||
    input.observedQuoteElapsedMs <= 0
  ) {
    return { stop: false, projectedFinishMs: null };
  }
  const requestsPerMs = input.observedQuoteRpcRequests / input.observedQuoteElapsedMs;
  const projectedFinishMs = input.nowMs + input.remainingEstimatedRpcRequests / requestsPerMs;
  return { stop: projectedFinishMs > input.softDeadlineMs, projectedFinishMs };
}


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

/** These adapters admit their own pinned header and supply its source clock. */
export function hasAdapterOwnedDexSourceHeader(kind: TargetDeployment["kind"]): boolean {
  return kind === "curve-stableswap" || kind === "curve-stableswap-ng" || kind === "curve-composite";
}

export function resolveTargetDeployment(target: DexMeasuredExecutionTarget): TargetDeployment | null {
  const registration = getDexExecutionCapabilityRegistration(target.adapterProfileId);
  if (!registration) return null;
  if (registration.adapterId === DEX_EXACT_QUOTE_ADAPTER_IDS.uniswapV4) {
    const deployment = getUniswapV4Deployment(target.chain);
    return deployment ? { kind: "uniswap-v4", config: deployment } : null;
  }
  if (registration.adapterId === DEX_EXACT_QUOTE_ADAPTER_IDS.fluidDex) {
    const deployment = getFluidDexDeployment(target.chain);
    return deployment ? { kind: "fluid-dex", config: deployment } : null;
  }
  if (registration.adapterId === DEX_EXACT_QUOTE_ADAPTER_IDS.curveCryptoSwap) {
    const prefix = `${target.chain.trim().toLowerCase()}:`;
    if (!target.poolId.toLowerCase().startsWith(prefix)) return null;
    const endpointAddress = target.poolId.slice(prefix.length).toLowerCase();
    const policy = getCurveCryptoSwapReviewedPolicy(target.chain, endpointAddress);
    return policy
      ? { kind: "curve-cryptoswap", config: { ...policy, endpointAddress: policy.poolAddress } }
      : null;
  }
  if (registration.adapterId === DEX_EXACT_QUOTE_ADAPTER_IDS.curveStableSwap) {
    const prefix = `${target.chain.trim().toLowerCase()}:`;
    if (!target.poolId.toLowerCase().startsWith(prefix)) return null;
    const endpointAddress = target.poolId.slice(prefix.length).toLowerCase();
    const policy = getCurveStableSwapPolicy(target.chain, endpointAddress);
    return policy?.scoreEligible && policy.mode === "active"
      ? { kind: "curve-stableswap", config: { ...policy, endpointAddress: policy.poolAddress } }
      : null;
  }
  if (registration.adapterId === DEX_EXACT_QUOTE_ADAPTER_IDS.curveStableSwapNg) {
    const prefix = `${target.chain.trim().toLowerCase()}:`;
    if (!target.poolId.toLowerCase().startsWith(prefix)) return null;
    const endpointAddress = target.poolId.slice(prefix.length).toLowerCase();
    const policy = getCurveStableSwapNgPolicy(target.chain, endpointAddress);
    return policy
      ? { kind: "curve-stableswap-ng", config: { ...policy, endpointAddress: policy.poolAddress } }
      : null;
  }
  if (registration.adapterId === DEX_EXACT_QUOTE_ADAPTER_IDS.curveComposite) {
    const prefix = `${target.chain.trim().toLowerCase()}:`;
    if (!target.poolId.toLowerCase().startsWith(prefix)) return null;
    const endpointAddress = target.poolId.slice(prefix.length).toLowerCase();
    const policy = getCurveCompositePolicy(target.chain, endpointAddress);
    return policy
      ? { kind: "curve-composite", config: { ...policy, endpointAddress: policy.poolAddress } }
      : null;
  }
  const deployment = registration.adapterId === DEX_EXACT_QUOTE_ADAPTER_IDS.quoterV2
    ? getDexMeasuredExecutionDeployment(target.adapterProfileId, target.chain)
    : null;
  return deployment ? { kind: "quoter-v2", config: deployment } : null;
}

export function isDexMeasuredExecutionTargetScoreEligible(target: DexMeasuredExecutionTarget): boolean {
  const registration = getDexExecutionCapabilityRegistration(target.adapterProfileId);
  if (!registration || !isDexExecutionProfileAdmittedForScoring(
    target,
    registration,
  )) return false;
  const deployment = resolveTargetDeployment(target);
  switch (deployment?.kind) {
    case "curve-cryptoswap":
      return true;
    case "curve-stableswap":
    case "curve-stableswap-ng":
      return deployment.config.mode === "active" && deployment.config.scoreEligible === true;
    case "uniswap-v4":
      return deployment.config.mode === "active" && deployment.config.scoreEligible === true;
    case "fluid-dex":
      return isDexExecutionProfileAdmittedForScoring(target, registration);
    case "quoter-v2":
      return isDexMeasuredExecutionDeploymentScoreEligible(target.adapterProfileId, target.chain);
    case "curve-composite":
      return matchesCurveCompositeTarget(target) &&
        deployment.config.mode === "active" && deployment.config.scoreEligible === true;
    case undefined:
      return false;
  }
}

/** Published catalogs are historical; current reviewed membership owns each quote lane. */
export function isDexMeasuredExecutionTargetInLane(
  target: DexMeasuredExecutionTarget,
  lane: "active" | "shadow",
): boolean {
  const deployment = resolveTargetDeployment(target);
  if (!deployment) return false;
  if ((deployment.kind === "quoter-v2" || deployment.kind === "uniswap-v4" || deployment.kind === "fluid-dex") &&
    target.protocol !== deployment.config.protocol) return false;
  if (lane === "active") return isDexMeasuredExecutionTargetScoreEligible(target);
  if (deployment.kind === "quoter-v2") {
    return !isDexMeasuredExecutionDeploymentScoreEligible(target.adapterProfileId, target.chain);
  }
  if (deployment.kind === "fluid-dex") {
    return !isDexMeasuredExecutionTargetScoreEligible(target);
  }
  if (deployment.kind === "curve-cryptoswap") {
    return false; // Reviewed CryptoSwap policies have no shadow mode.
  }
  return deployment.config.mode === "shadow";
}

export function isDiagnosticDexMeasuredQuoteFailure(outcome: Pick<DexMeasuredQuoteOutcome, "status" | "failureReason" | "target">): boolean {
  return (
    outcome.status === "failed" &&
    (outcome.failureReason === DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE ||
      (outcome.failureReason === "profile-validation:quote-price-mismatch" && outcome.target.tokenOut.trackedAssetId == null))
  );
}

export function summarizeMeasuredExecutionQuoteFailures(
  outcomes: readonly DexMeasuredQuoteOutcome[],
  oversizedTargetIds: ReadonlySet<string> = new Set(),
): {
  attemptedFailureCount: number;
  scoreEligibleAttemptedFailureCount: number;
  scoreEligibleDiagnosticFailureCount: number;
  scoreEligibleBlockingFailureCount: number;
  diagnosticAttemptedFailureCount: number;
  positiveEmptyPoolCount: number;
  scoreEligiblePositiveEmptyPoolCount: number;
} {
  const attemptedFailures = outcomes.filter(
    (outcome) =>
      outcome.observedThisRun !== false &&
      outcome.status === "failed" &&
      outcome.failureReason !== "budget-deferred" &&
      outcome.failureReason !== "score-bearing-route-unavailable",
  );
  const scoreEligibleFailures = attemptedFailures.filter(
    (outcome) =>
      !oversizedTargetIds.has(outcome.target.targetId) &&
      isDexMeasuredExecutionTargetScoreEligible(outcome.target),
  );
  const scoreEligibleDiagnosticFailureCount = scoreEligibleFailures.filter(isDiagnosticDexMeasuredQuoteFailure).length;
  const positiveEmpty = outcomes.filter((outcome) => outcome.status === "failed"
    && outcome.failureReason === "pool-uninitialized-or-empty"
    && readPositiveEmptyPoolProof(outcome.rawPayload) != null);
  const scoreEligiblePositiveEmptyPoolCount = positiveEmpty.filter((outcome) =>
    isDexMeasuredExecutionTargetScoreEligible(outcome.target)).length;
  const attemptedPositiveEmptyCount = scoreEligibleFailures.filter((outcome) => positiveEmpty.includes(outcome)).length;
  const scoreEligibleBlockingFailureCount = scoreEligibleFailures.length - scoreEligibleDiagnosticFailureCount - attemptedPositiveEmptyCount;
  return {
    attemptedFailureCount: attemptedFailures.length,
    scoreEligibleAttemptedFailureCount: scoreEligibleFailures.length,
    scoreEligibleDiagnosticFailureCount,
    positiveEmptyPoolCount: positiveEmpty.length,
    scoreEligiblePositiveEmptyPoolCount,
    scoreEligibleBlockingFailureCount,
    diagnosticAttemptedFailureCount: Math.max(
      0,
      attemptedFailures.length - scoreEligibleFailures.length - oversizedTargetIds.size,
    ) + scoreEligibleDiagnosticFailureCount,
  };
}

function countAdmissionBatches<T>(
  values: readonly T[],
  groupKey: (value: T) => string,
): number {
  const counts = new Map<string, number>();
  for (const value of values) {
    const key = groupKey(value);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.values()].reduce(
    (sum, count) => sum + Math.ceil(count / CONSERVATIVE_MULTICALL_BATCH_SIZE),
    0,
  );
}

function estimateDeploymentSetupRpcRequests(deployment: TargetDeployment): number {
  switch (deployment.kind) {
    case "quoter-v2":
      return 2; // Quoter and factory bytecode.
    case "uniswap-v4":
      return 4; // PoolManager, StateView, Quoter bytecode, then immutable bindings.
    case "fluid-dex":
      return 5; // Resolver, ReservesResolver, Factory, Liquidity bytecode, then immutable FACTORY()/LIQUIDITY() bindings.
    case "curve-cryptoswap":
      return 10; // Pool/dependency code, dependency addresses, coins, and kill-state probe.
    case "curve-stableswap":
      return 5 + deployment.config.poolTokens.length * 2;
    case "curve-stableswap-ng":
      return 6 + deployment.config.poolTokens.length * 2;
    case "curve-composite":
      // Two pinned-header reads, three code proofs, three factory bindings,
      // one five-request branch proof, then every pool coin and execution-token
      // decimal. Derive the variable portion so wider metapools stay bounded.
      return 13 +
        deployment.config.poolTokens.length +
        deployment.config.executionTokens.length;
  }
}

export interface AdmissionRpcRequestEstimate {
  setupRpcRequests: number;
  quoteRpcRequests: number;
  totalRpcRequests: number;
}

export function estimateAdmissionCohortRpcRequestBreakdown(
  targets: readonly DexMeasuredExecutionTarget[],
  refinementRounds = MEASURED_EXECUTION_REFINEMENT_ROUNDS,
): AdmissionRpcRequestEstimate {
  const executable = targets.flatMap((target) => {
    const deployment = resolveTargetDeployment(target);
    return deployment ? [{ target, deployment }] : [];
  });
  const chainSetupRpcRequests = new Set(
    executable.map((row) => row.target.chain.trim().toLowerCase()),
  ).size + new Set(
    executable.filter((row) => !hasAdapterOwnedDexSourceHeader(row.deployment.kind))
      .map((row) => row.target.chain.trim().toLowerCase()),
  ).size; // One shared pinned-header read only where adapters do not already own it.
  const deployments = new Map<string, TargetDeployment>();
  for (const row of executable) {
    const deploymentKey = [
      row.target.chain.trim().toLowerCase(),
      row.deployment.kind,
      row.deployment.config.endpointAddress,
    ].join(":");
    if (!deployments.has(deploymentKey)) deployments.set(deploymentKey, row.deployment);
  }
  const deploymentSetupRpcRequests = [...deployments.values()].reduce(
    (sum, deployment) => sum + estimateDeploymentSetupRpcRequests(deployment),
    0,
  );
  const quoterRows = executable.filter((row) => row.deployment.kind === "quoter-v2");
  const uniswapV4Rows = executable.filter(
    (row) => row.deployment.kind === "uniswap-v4",
  );
  const fluidDexRows = executable.filter(
    (row) => row.deployment.kind === "fluid-dex",
  );
  const quoteGroupKey = (row: typeof executable[number]) =>
    `${row.target.chain}:${row.deployment.kind}`;
  let quoteRpcRequests = countAdmissionBatches(
    quoterRows,
    (row) => {
      const deployment = row.deployment;
      return deployment.kind === "quoter-v2"
        ? `${row.target.chain}:${deployment.config.adapterProfileId}:${deployment.config.factoryAddress}`
        : `${row.target.chain}:unsupported`;
    },
  );
  quoteRpcRequests += countAdmissionBatches(
    uniswapV4Rows,
    (row) => `${row.target.chain}:uniswap-v4-pool-state`,
  );
  // Fluid pool binding runs Pass 1 (getDexId + getDexTokens), Pass 2 (getDexAddress),
  // and Pass 3 (DexReservesResolver.getPoolReservesAdjusted).
  //
  // This is the nominal cost. It excludes the direct swapIn calls that confirm a
  // zero quote, because their number is known only after quoting: at most one more
  // batch per quote batch, plus one single-call retry per empty revert. They draw
  // on the lane's shared runtime budget. If it runs out, the target is
  // unavailable, never zero.
  quoteRpcRequests += 3 * countAdmissionBatches(
    fluidDexRows,
    (row) => `${row.target.chain}:fluid-dex-pool-binding`,
  );

  const probeNotionals = [...new Set(
    executable.flatMap((row) => getDexMeasuredExecutionProbeNotionals(row.target.retainedTvlUsd)),
  )];
  for (const notional of probeNotionals) {
    quoteRpcRequests += countAdmissionBatches(
      executable.filter((row) =>
        getDexMeasuredExecutionProbeNotionals(row.target.retainedTvlUsd).includes(notional),
      ),
      quoteGroupKey,
    );
  }
  quoteRpcRequests += refinementRounds * countAdmissionBatches(executable, quoteGroupKey);
  // Quoter inner reverts receive serialized confirmation; reserve one per target.
  quoteRpcRequests += quoterRows.length;
  const setupRpcRequests = chainSetupRpcRequests + deploymentSetupRpcRequests;
  return {
    setupRpcRequests,
    quoteRpcRequests,
    totalRpcRequests: setupRpcRequests + quoteRpcRequests,
  };
}

export function estimateAdmissionCohortRpcRequests(
  targets: readonly DexMeasuredExecutionTarget[],
  refinementRounds = MEASURED_EXECUTION_REFINEMENT_ROUNDS,
): number {
  return estimateAdmissionCohortRpcRequestBreakdown(targets, refinementRounds).totalRpcRequests;
}

export interface PublishedScoreBearingDexRoute {
  stablecoinId: string;
  observation: DexExitRouteObservation;
}

export interface ExpiringScoreBearingPriorityPacket {
  targetIds: string[];
  observedAtSec: number;
  expiresAtSec: number;
  estimatedRpcRequests: number;
}

function publishedRouteMatchesTarget(
  row: PublishedScoreBearingDexRoute,
  target: DexMeasuredExecutionTarget,
): boolean {
  const observation = row.observation;
  if (
    row.stablecoinId !== target.stablecoinId ||
    observation.adapterProfileId !== target.adapterProfileId ||
    observation.scope.kind !== "chain-contract" ||
    canonicalExitRouteChain(observation.scope.chain) !==
      canonicalExitRouteChain(target.chain) ||
    canonicalExitRouteScopedKey(
      observation.scope.chain,
      observation.scope.contractOrPoolId,
    ) !== canonicalExitRouteScopedKey(target.chain, target.poolId)
  ) {
    return false;
  }
  const trackedOutput = target.tokenOut.trackedAssetId;
  if (
    trackedOutput &&
    observation.output.trackedAssetIds?.includes(trackedOutput)
  ) {
    return true;
  }
  return observation.output.assetKeys?.includes(
    canonicalExitRouteAssetKey(target.chain, target.tokenOut.address),
  ) ?? false;
}

/**
 * Select one bounded packet whose currently published score-bearing route is
 * closest to expiry. Identity-ambiguous observations are ignored. The legacy
 * Curve 3pool directions remain one atomic packet.
 */
export function selectExpiringScoreBearingPriorityPacket(
  targets: readonly DexMeasuredExecutionTarget[],
  publishedRoutes: readonly PublishedScoreBearingDexRoute[],
  maxEstimatedRpcRequests = MAX_EXPIRING_PRIORITY_RPC_REQUESTS,
): ExpiringScoreBearingPriorityPacket | null {
  const effectiveMaxEstimatedRpcRequests = Math.min(
    maxEstimatedRpcRequests,
    MAX_EXPIRING_PRIORITY_RPC_REQUESTS,
  );
  const matched = new Map<
    string,
    { target: DexMeasuredExecutionTarget; observedAtSec: number }
  >();
  for (const row of publishedRoutes) {
    const observation = row.observation;
    if (!isScoreBearingRoute(row)) {
      continue;
    }
    const candidates = targets.filter((target) =>
      publishedRouteMatchesTarget(row, target),
    );
    if (candidates.length !== 1) continue;
    const target = candidates[0]!;
    const current = matched.get(target.targetId);
    if (
      current === undefined ||
      observation.observedAt < current.observedAtSec
    ) {
      matched.set(target.targetId, {
        target,
        observedAtSec: observation.observedAt,
      });
    }
  }

  const packets = new Map<
    string,
    Array<{ target: DexMeasuredExecutionTarget; observedAtSec: number }>
  >();
  for (const row of matched.values()) {
    const packetKey =
      row.target.adapterProfileId === CURVE_STABLESWAP_ADAPTER_PROFILE_ID
        ? [
            row.target.stablecoinId,
            row.target.adapterProfileId,
            canonicalExitRouteScopedKey(row.target.chain, row.target.poolId),
          ].join("\u0000")
        : row.target.targetId;
    const packet = packets.get(packetKey) ?? [];
    packet.push(row);
    packets.set(packetKey, packet);
  }

  return (
    [...packets.values()]
      .map((packet) => {
        const packetTargets = packet
          .map((row) => row.target)
          .sort((left, right) => left.targetId.localeCompare(right.targetId));
        if (
          packetTargets[0]?.adapterProfileId ===
          CURVE_STABLESWAP_ADAPTER_PROFILE_ID
        ) {
          const first = packetTargets[0];
          const poolKey = canonicalExitRouteScopedKey(
            first.chain,
            first.poolId,
          );
          const expectedTargetIds = targets
            .filter(
              (target) =>
                target.stablecoinId === first.stablecoinId &&
                target.adapterProfileId === first.adapterProfileId &&
                canonicalExitRouteScopedKey(target.chain, target.poolId) ===
                  poolKey,
            )
            .map((target) => target.targetId)
            .sort();
          if (
            expectedTargetIds.length < 2 ||
            expectedTargetIds.length !== packetTargets.length ||
            expectedTargetIds.some(
              (targetId, index) =>
                targetId !== packetTargets[index]?.targetId,
            )
          ) {
            return null;
          }
        }
        const estimatedRpcRequests =
          estimateAdmissionCohortRpcRequests(packetTargets);
        const observedAtSec = Math.min(
          ...packet.map((row) => row.observedAtSec),
        );
        const expiresAtSec = Math.min(
          ...packet.map(
            (row) =>
              row.observedAtSec +
              getDexMeasuredExecutionFreshnessMaxSec(),
          ),
        );
        return {
          targetIds: packetTargets.map((target) => target.targetId),
          observedAtSec,
          expiresAtSec,
          estimatedRpcRequests,
        };
      })
      .filter(
        (
          packet,
        ): packet is ExpiringScoreBearingPriorityPacket => packet !== null,
      )
      .filter(
        (packet) =>
          packet.estimatedRpcRequests > 0 &&
          packet.estimatedRpcRequests <= effectiveMaxEstimatedRpcRequests,
      )
      .sort(
        (left, right) =>
          left.expiresAtSec - right.expiresAtSec ||
          left.targetIds.join("\u0000").localeCompare(
            right.targetIds.join("\u0000"),
          ),
      )[0] ?? null
  );
}

interface PublishedDexScoreDetailsRow {
  stablecoin_id: string;
  score_components_json: string;
}

export async function loadPublishedScoreBearingDexRoutes(
  db: D1Database,
  signal?: AbortSignal,
): Promise<PublishedScoreBearingDexRoute[] | null> {
  try {
    throwIfAborted(signal);
    // Idempotent read: a transient D1 overload must not skip the whole
    // score-bearing run (the caller treats null as route-load failure).
    const result = await runWithOverloadRetry(
      () =>
        db
          .prepare(
            `SELECT stablecoin_id, score_components_json
           FROM dex_liquidity
          WHERE ${DEX_LIQUIDITY_PUBLISHED_ROW_FILTER}
            AND score_components_json IS NOT NULL
            AND instr(score_components_json, '"measured-executable-depth"') > 0
          ORDER BY stablecoin_id`,
          )
          .all<PublishedDexScoreDetailsRow>(),
      3,
      signal,
    );
    throwIfAborted(signal);
    const publishedRoutes: PublishedScoreBearingDexRoute[] = [];
    for (const row of result.results ?? []) {
      const details = parseJsonObject(row.score_components_json);
      const observations = DexExitRouteObservationsSchema.safeParse(details?.exitRouteObservations);
      if (!observations.success) continue;
      for (const observation of observations.data) {
        publishedRoutes.push({
          stablecoinId: row.stablecoin_id,
          observation,
        });
      }
    }
    return publishedRoutes;
  } catch (error) {
    rethrowIfAborted(error, signal);
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "measured_execution.score_bearing_route_load_failed",
      job: "sync-cl-exit-depth",
      message: "Could not load published score-bearing routes",
      error,
    });
    return null;
  }
}

function isScoreBearingRoute(row: PublishedScoreBearingDexRoute): boolean {
  return (
    row.observation.scoreEligible === true &&
    row.observation.evidenceKind === "measured-executable-depth" &&
    Boolean(row.observation.adapterProfileId)
  );
}

export function admitTargetsWithinBudget(
  targets: readonly DexMeasuredExecutionTarget[],
  options: {
    cursor?: string | null;
    maxEstimatedRpcRequests?: number;
    refinementRounds?: number;
    priorityTargetIds?: ReadonlySet<string>;
    priorityMaxEstimatedRpcRequests?: number;
  } = {},
): {
  admitted: Set<string>;
  deferred: Set<string>;
  oversized: Set<string>;
  priorityAdmitted: Set<string>;
  oversizedCoinIds: string[];
  estimatedRpcRequests: number;
  estimatedSetupRpcRequests: number;
  estimatedQuoteRpcRequests: number;
  nextCursor: string | null;
} {
  const deferred = new Set<string>();
  const byCoin = new Map<string, DexMeasuredExecutionTarget[]>();
  for (const target of targets) {
    const rows = byCoin.get(target.stablecoinId) ?? [];
    rows.push(target);
    byCoin.set(target.stablecoinId, rows);
  }
  const ranked = [...byCoin].sort((left, right) => {
    const leftTvl = left[1].reduce((sum, target) => sum + target.retainedTvlUsd, 0);
    const rightTvl = right[1].reduce((sum, target) => sum + target.retainedTvlUsd, 0);
    return rightTvl - leftTvl || left[0].localeCompare(right[0]);
  });
  const rotated = rotateFromCursor(ranked, options.cursor, ([stablecoinId]) => stablecoinId, {
    startAfterCursor: true,
  }).items;
  const admitted = new Set<string>();
  const oversized = new Set<string>();
  const priorityAdmitted = new Set<string>();
  const oversizedCoinIds: string[] = [];
  const maxEstimatedRpcRequests = options.maxEstimatedRpcRequests ?? MAX_ADMISSION_RPC_REQUESTS;
  let estimatedRpcRequests = 0;
  let estimatedSetupRpcRequests = 0;
  let estimatedQuoteRpcRequests = 0;
  const admittedTargets: DexMeasuredExecutionTarget[] = [];
  const priorityTargets = targets.filter((target) =>
    options.priorityTargetIds?.has(target.targetId),
  );
  if (priorityTargets.length > 0) {
    const priorityEstimate = estimateAdmissionCohortRpcRequestBreakdown(
      priorityTargets,
      options.refinementRounds ?? MEASURED_EXECUTION_REFINEMENT_ROUNDS,
    );
    const priorityLimit = Math.min(
      maxEstimatedRpcRequests,
      MAX_EXPIRING_PRIORITY_RPC_REQUESTS,
      options.priorityMaxEstimatedRpcRequests ??
        MAX_EXPIRING_PRIORITY_RPC_REQUESTS,
    );
    if (
      priorityEstimate.totalRpcRequests > 0 &&
      priorityEstimate.totalRpcRequests <= priorityLimit
    ) {
      admittedTargets.push(...priorityTargets);
      estimatedRpcRequests = priorityEstimate.totalRpcRequests;
      estimatedSetupRpcRequests = priorityEstimate.setupRpcRequests;
      estimatedQuoteRpcRequests = priorityEstimate.quoteRpcRequests;
      for (const target of priorityTargets) {
        admitted.add(target.targetId);
        priorityAdmitted.add(target.targetId);
      }
    }
  }
  let nextCursor = options.cursor ?? null;
  let cursorFrozen = false;
  for (const [stablecoinId, originalCoinTargets] of rotated) {
    const coinTargets = originalCoinTargets.filter(
      (target) => !priorityAdmitted.has(target.targetId),
    );
    if (coinTargets.length === 0) continue;
    const refinementRounds = options.refinementRounds ?? MEASURED_EXECUTION_REFINEMENT_ROUNDS;
    const coinEstimatedRpcRequests = estimateAdmissionCohortRpcRequests(
      coinTargets,
      refinementRounds,
    );
    if (coinEstimatedRpcRequests > maxEstimatedRpcRequests) {
      oversizedCoinIds.push(stablecoinId);
      for (const target of coinTargets) {
        deferred.add(target.targetId);
        oversized.add(target.targetId);
      }
      continue;
    }
    const candidateEstimate = estimateAdmissionCohortRpcRequestBreakdown(
      [...admittedTargets, ...coinTargets],
      refinementRounds,
    );
    if (candidateEstimate.totalRpcRequests > maxEstimatedRpcRequests) {
      cursorFrozen = true;
      for (const target of coinTargets) deferred.add(target.targetId);
      continue;
    }
    estimatedRpcRequests = candidateEstimate.totalRpcRequests;
    estimatedSetupRpcRequests = candidateEstimate.setupRpcRequests;
    estimatedQuoteRpcRequests = candidateEstimate.quoteRpcRequests;
    admittedTargets.push(...coinTargets);
    for (const target of coinTargets) admitted.add(target.targetId);
    if (!cursorFrozen) nextCursor = stablecoinId;
  }
  return {
    admitted,
    deferred,
    oversized,
    priorityAdmitted,
    oversizedCoinIds,
    estimatedRpcRequests,
    estimatedSetupRpcRequests,
    estimatedQuoteRpcRequests,
    nextCursor,
  };
}

export function estimateAdmissionRotationCycles(
  targets: readonly DexMeasuredExecutionTarget[],
  options: Parameters<typeof admitTargetsWithinBudget>[1] = {},
  firstAdmission?: ReturnType<typeof admitTargetsWithinBudget>,
): number | null {
  if (targets.length === 0) return 0;
  const uncovered = new Set(targets.map((target) => target.targetId));
  const seenCursors = new Set<string>();
  let cursor = options.cursor ?? null;
  const maximumCycles = new Set(targets.map((target) => target.stablecoinId)).size + 1;

  for (let cycle = 1; cycle <= maximumCycles; cycle++) {
    const cursorKey = cursor ?? "<start>";
    if (seenCursors.has(cursorKey)) return null;
    seenCursors.add(cursorKey);
    const admission = cycle === 1 && firstAdmission
      ? firstAdmission
      : admitTargetsWithinBudget(targets, { ...options, cursor });
    for (const targetId of admission.oversized) uncovered.delete(targetId);
    for (const targetId of admission.admitted) uncovered.delete(targetId);
    if (uncovered.size === 0) return cycle;
    cursor = admission.nextCursor;
  }
  return null;
}

export function resolveMeasuredExecutionCronStatus(input: {
  attemptedFailureCount: number;
  deferredCount: number;
  /** Coin cohorts admission can never measure inside one rotation. */
  oversizedCoinCount?: number;
  admissionRotationCycles: number | null;
  cursorWriteStatus: "not-needed" | "written" | "write-failed";
  maxAdmissionRotationCycles?: number;
}): "ok" | "degraded" {
  return (
    input.attemptedFailureCount > 0 ||
    (input.oversizedCoinCount ?? 0) > 0 ||
    input.admissionRotationCycles === null ||
    input.admissionRotationCycles > (input.maxAdmissionRotationCycles ?? MAX_ADMISSION_ROTATION_CYCLES) ||
    input.cursorWriteStatus === "write-failed" ||
    (input.deferredCount > 0 && input.cursorWriteStatus !== "written")
  )
    ? "degraded"
    : "ok";
}

export function hasCompleteDexMeasuredQuoteProgress(input: {
  target: DexMeasuredExecutionTarget;
  points: readonly Pick<DexMeasuredRawQuotePoint, "inputUsd">[];
  stopped: boolean;
}): boolean {
  if (input.points.length === 0) return false;
  if (input.stopped) return true;
  return getDexMeasuredExecutionProbeNotionals(input.target.retainedTvlUsd).every((notional) =>
    input.points.some((point) => Math.abs(point.inputUsd - notional) <= 0.02),
  );
}
