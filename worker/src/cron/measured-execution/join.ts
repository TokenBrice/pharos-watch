import {
  CURVE_STABLESWAP_MIN_COMPLETE_CYCLES,
  CURVE_STABLESWAP_MIN_SUCCESSFUL_OBSERVATIONS,
  CURVE_STABLESWAP_NG_MIN_COMPLETE_CYCLES,
  CURVE_STABLESWAP_NG_MIN_SUCCESSFUL_OBSERVATIONS,
  isMatureFreshCurveHistory,
} from "@shared/lib/p4-exit-route-capability-policy";
import { canonicalExitRouteScopedId } from "@shared/types/exit-route-identity";
import {
  DEX_MEASURED_FRESHNESS_MAX_SEC,
  type DexNativeExecutionDiagnostic,
  isDexMeasuredExecutionObservationHistoryMature,
  toDexMeasuredExecutionPublicProfile,
  validateDexMeasuredExecutionProfile,
  type DexMeasuredExecutionProfile,
  type DexMeasuredExecutionPublicProfile,
  type DexMeasuredExecutionTarget,
  type DexMeasuredExecutionValidationReason,
} from "@shared/types/measured-execution";
import type { DexExecutionCapabilityGate } from "@shared/types/dex-execution";
import {
  DEX_MEASURED_CLOSURE_VALUATION_UNAVAILABLE, DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE,
  getCurveFiatMarketAssetId, hasCurveFiatMarketValuation, hasQuotedCurveFiatMarketValuation,
} from "./valuation-admission";
import type { PoolEntry } from "../dex-liquidity/types";
import {
  CURVE_CRYPTOSWAP_ADAPTER_PROFILE_ID,
  getCurveCryptoSwapReviewedPolicy,
  validateCurveCryptoSwapProfileProof,
} from "./curve-cryptoswap";
import {
  CURVE_STABLESWAP_ADAPTER_PROFILE_ID,
  getCurveStableSwapPolicy,
  resolveCurveStableSwapTokenIndices,
  validateCurveStableSwapProfileProof,
} from "./curve-stableswap";
import {
  CURVE_STABLESWAP_NG_ADAPTER_PROFILE_ID,
  getCurveStableSwapNgPolicy,
  validateCurveStableSwapNgProfileProof,
} from "./curve-stableswap-ng";
import {
  CURVE_METAPOOL_ADAPTER_PROFILE_ID,
  CURVE_RATE_BEARING_ADAPTER_PROFILE_ID,
  getCurveCompositePolicy,
} from "@shared/lib/curve-composite-policies";
import { validateCurveCompositeProfileProof } from "./curve-composite";
import {
  loadLatestPublishedDexMeasuredQuoteEvidence,
  materializeDexMeasuredQuoteProfile,
  type LoadedDexMeasuredQuoteEvidence,
} from "./persistence";
import { validateQuoterV2ProfileProof } from "./quoter-v2";
import { getDexMeasuredExecutionDeployment, isDexMeasuredExecutionDeploymentScoreEligible } from "./registry";
import { isDexMeasuredExecutionTargetScoreEligible } from "./admission";
import { logWorkerEvent } from "../../lib/structured-log";
import {
  UNISWAP_V4_ADAPTER_PROFILE_ID,
  getUniswapV4Deployment,
  validateUniswapV4ProfileProof,
} from "./uniswap-v4";
import {
  FLUID_DEX_ADAPTER_PROFILE_ID,
  getFluidDexDeployment,
  validateFluidDexProfileProof,
} from "./fluid-dex";

import { loadCurrentNativeDexGeneration } from "./native-generation-store";
import { throwIfAborted } from "../../lib/abort";
import type { SolanaDexNativePoint } from "@shared/types/solana-dex-bank";

/** No history fallback and no score-facing native profile or EVM pointer access. */
export async function loadNativeDexExecutionDiagnostic(input: {
  db: D1Database;
  profileId: DexNativeExecutionDiagnostic["profileId"];
  nowSec: number;
  signal?: AbortSignal;
}): Promise<DexNativeExecutionDiagnostic> {
  const diagnostic: DexNativeExecutionDiagnostic = {
    profileId: input.profileId, status: "missing", reason: "native-pointer-missing",
    generationId: null, sourceGenerationId: null, publishedAt: null,
    freshnessMaxSec: DEX_MEASURED_FRESHNESS_MAX_SEC, scoreEligible: false, quotes: [],
  };
  try {
    const generation = await loadCurrentNativeDexGeneration(input.db, input.profileId, input.signal);
    if (!generation) return diagnostic;
    diagnostic.generationId = generation.generationId;
    diagnostic.sourceGenerationId = generation.sourceGenerationId;
    diagnostic.publishedAt = generation.publishedAt;
    if (generation.publishedAt > input.nowSec) {
      return { ...diagnostic, status: "unavailable", reason: "native-generation-future" };
    }
    const generationStale = input.nowSec - generation.publishedAt > diagnostic.freshnessMaxSec;
    diagnostic.quotes = generation.quotes.map((quote) => {
      const stale = generationStale || quote.points.some((point) => input.nowSec - point.quotedAt > diagnostic.freshnessMaxSec);
      const failed = quote.points.find((point): point is Exclude<SolanaDexNativePoint, { status: "full-fill" }> => point.status === "failed");
      const unavailable = quote.points.find((point): point is Exclude<SolanaDexNativePoint, { status: "full-fill" }> => point.status === "unavailable");
      const status: DexNativeExecutionDiagnostic["quotes"][number]["status"] = stale ? "stale" : unavailable ? "unavailable" : failed ? "failed" : "current";
      const reason = stale ? "native-observation-stale"
        : unavailable?.reason ?? failed?.reason ?? "native-diagnostic-only";
      return { targetId: quote.target.targetId, stablecoinId: quote.target.stablecoinId,
        poolAddress: quote.target.poolAddress, slot: quote.bank?.slot ?? null,
        status, reason, points: quote.points };
    });
    diagnostic.status = generationStale ? "stale"
      : diagnostic.quotes.length === 0 ? "missing"
      : diagnostic.quotes.some((quote) => quote.status === "unavailable") ? "unavailable"
      : diagnostic.quotes.some((quote) => quote.status === "stale") ? "stale"
      : diagnostic.quotes.some((quote) => quote.status === "failed") ? "failed" : "current";
    diagnostic.reason = generationStale ? "native-generation-stale"
      : diagnostic.quotes.length === 0 ? "native-target-missing"
      : diagnostic.quotes.find((quote) => quote.status === diagnostic.status)?.reason ?? "native-diagnostic-only";
    return diagnostic;
  } catch (error) {
    throwIfAborted(input.signal);
    logWorkerEvent({ scope: "lib", level: "warn", event: "native_generation_load_failed",
      job: "sync-cl-exit-depth", message: "Native diagnostic generation unavailable", error });
    return { ...diagnostic, status: "unavailable", reason: "native-generation-unavailable", quotes: [] };
  }
}
export interface DexMeasuredExecutionJoinDiagnostics {
  targetCount: number;
  measuredCount: number;
  lastKnownGoodCount: number;
  gatedCount: number;
  failuresByReason: Record<string, number>;
  quoteGenerationId: string | null;
  targetGenerationId: string | null;
}

export type DexMeasuredExecutionRetainedRoutePools = Map<string, PoolEntry[]>;
export type LoadedDexMeasuredQuote = LoadedDexMeasuredQuoteEvidence["byTargetId"] extends Map<string, infer T>
  ? T
  : never;

function gate(
  reason: DexExecutionCapabilityGate["reason"],
  validationIssues?: readonly DexMeasuredExecutionValidationReason[],
): DexExecutionCapabilityGate {
  return { family: "measured-execution", reason,
    ...(reason === "invalid-observation" && validationIssues?.length
      ? { validationIssues: [...new Set(validationIssues)] } : {}) };
}

export function applyDexMeasuredExecutionGate(
  pool: PoolEntry,
  reason: DexExecutionCapabilityGate["reason"],
  validationIssues?: readonly DexMeasuredExecutionValidationReason[],
): void {
  pool.extra = { ...(pool.extra ?? {}) };
  if (pool.extra.ammExecutionModel) {
    if (pool.extra.executionCapabilityGate?.family === "measured-execution") {
      delete pool.extra.executionCapabilityGate;
    }
    return;
  }
  pool.extra.executionCapabilityGate = gate(reason, validationIssues);
}

function increment(record: Record<string, number>, reason: string): void {
  record[reason] = (record[reason] ?? 0) + 1;
}

export async function loadDexMeasuredExecutionJoinEvidence(
  db: D1Database,
  assessmentAtSec: number,
  signal?: AbortSignal,
  options: {
    publishedAtCeilingSec?: number;
    getClosedSessionStartSec?: (target: DexMeasuredExecutionTarget) => number | null;
  } = {},
): Promise<LoadedDexMeasuredQuoteEvidence | null> {
  try {
    return await loadLatestPublishedDexMeasuredQuoteEvidence(db, assessmentAtSec, signal, {
      deferProfiles: true,
      ...options,
    });
  } catch (error) {
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "quote_generation_load_failed",
      job: "sync-cl-exit-depth",
      message: "Failed to load measured-execution quote generation",
      error,
    });
    return null;
  }
}

function quoteFailureGateReason(
  failureReasons: readonly (string | null | undefined)[],
): Extract<DexExecutionCapabilityGate["reason"], "budget-deferred" | "quote-failed"> {
  return failureReasons.length > 0 && failureReasons.every((reason) => reason === "budget-deferred")
    ? "budget-deferred"
    : "quote-failed";
}

/** Fixed-code policies require their pin; reviewed families prove dependencies at quote time. */
type ResolvedDeploymentEndpoint =
  | { endpointAddress: string; expectedCodeHash: string }
  | {
      poolAddress: string;
      expectedPoolCodeHash?: string;
      identityAnchor?: "pinned-pool-code" | "reviewed-deployment-family";
    };

interface DeploymentEndpointBinding {
  resolve(profile: DexMeasuredExecutionProfile): ResolvedDeploymentEndpoint | null;
  validate(profile: DexMeasuredExecutionProfile): string[];
}

const quoterV2DeploymentBinding: DeploymentEndpointBinding = {
  resolve: (profile) => getDexMeasuredExecutionDeployment(profile.adapterProfileId, profile.chain),
  validate: validateQuoterV2ProfileProof,
};

const curveCompositeDeploymentBinding: DeploymentEndpointBinding = {
  resolve: (profile) => getCurveCompositePolicy(profile.chain, profile.executionEndpoint.address),
  validate: validateCurveCompositeProfileProof,
};

/**
 * Deployment resolution per adapter profile. Curve pool policies key on the
 * execution endpoint address itself, so an unreviewed endpoint resolves to
 * null and joins as "deployment-missing".
 */
const DEPLOYMENT_ENDPOINT_BINDINGS: ReadonlyMap<string, DeploymentEndpointBinding> = new Map([
  ["uniswap-v3-quoter-v2", quoterV2DeploymentBinding],
  ["pancakeswap-v3-quoter-v2", quoterV2DeploymentBinding],
  ["aerodrome-slipstream-quoter-v2", quoterV2DeploymentBinding],
  ["hyperswap-v3-quoter-v2", quoterV2DeploymentBinding],
  ["kodiak-v3-quoter-v2", quoterV2DeploymentBinding],
  ["aero-slipstream-metaquoter", quoterV2DeploymentBinding],
  [UNISWAP_V4_ADAPTER_PROFILE_ID, {
    resolve: (profile) => getUniswapV4Deployment(profile.chain),
    validate: validateUniswapV4ProfileProof,
  }],
  [FLUID_DEX_ADAPTER_PROFILE_ID, {
    resolve: (profile) => getFluidDexDeployment(profile.chain),
    validate: validateFluidDexProfileProof,
  }],
  [CURVE_CRYPTOSWAP_ADAPTER_PROFILE_ID, {
    resolve: (profile) => getCurveCryptoSwapReviewedPolicy(profile.chain, profile.executionEndpoint.address),
    validate: validateCurveCryptoSwapProfileProof,
  }],
  [CURVE_STABLESWAP_ADAPTER_PROFILE_ID, {
    resolve: (profile) => getCurveStableSwapPolicy(profile.chain, profile.executionEndpoint.address),
    validate: validateCurveStableSwapProfileProof,
  }],
  [CURVE_STABLESWAP_NG_ADAPTER_PROFILE_ID, {
    resolve: (profile) => getCurveStableSwapNgPolicy(profile.chain, profile.executionEndpoint.address),
    validate: validateCurveStableSwapNgProfileProof,
  }],
  [CURVE_RATE_BEARING_ADAPTER_PROFILE_ID, curveCompositeDeploymentBinding],
  [CURVE_METAPOOL_ADAPTER_PROFILE_ID, curveCompositeDeploymentBinding],
]);

function deploymentIssues(profile: DexMeasuredExecutionProfile): string[] {
  const binding = DEPLOYMENT_ENDPOINT_BINDINGS.get(profile.adapterProfileId);
  if (!binding) return ["adapter-profile-unsupported"];
  const deployment = binding.resolve(profile);
  if (!deployment) return ["deployment-missing"];
  const issues: string[] = [];
  const poolPolicy = "poolAddress" in deployment;
  const endpointAddress = poolPolicy ? deployment.poolAddress : deployment.endpointAddress;
  const expectedCodeHash = poolPolicy ? deployment.expectedPoolCodeHash : deployment.expectedCodeHash;
  if (profile.executionEndpoint.address !== endpointAddress) {
    issues.push("endpoint-address-mismatch");
  }
  if (
    !(poolPolicy && deployment.identityAnchor === "reviewed-deployment-family") &&
    profile.executionEndpoint.codeHash !== expectedCodeHash
  ) {
    issues.push("endpoint-code-hash-mismatch");
  }
  issues.push(...binding.validate(profile));
  return issues;
}

/**
 * Re-admits one loaded measured quote outside a pool join (the V9 capture route overlay), through the same
 * profile-integrity, deployment-binding and activation gates `joinDexMeasuredExecutionEvidence` applies. No
 * newer pool snapshot exists at capture time, so the quote's own target is the comparison target; pool and
 * valuation gates stay with the caller. Returns the public profile with its producer history, or the issues.
 */
export function admitDexMeasuredQuoteForReuse(
  quote: LoadedDexMeasuredQuote,
  nowSec: number,
): { profile: DexMeasuredExecutionPublicProfile } | { issues: string[] } {
  if (quote.status !== "measured") return { issues: [`quote-${quote.status}`] };
  let profile: DexMeasuredExecutionProfile | null;
  try {
    profile = materializeDexMeasuredQuoteProfile(quote);
  } catch {
    return { issues: ["invalid-profile"] };
  }
  if (!profile) return { issues: ["profile-missing"] };
  const issues: string[] = [
    ...validateDexMeasuredExecutionProfile({
      profile,
      quotedTarget: quote.quotedTarget,
      currentTarget: quote.quotedTarget,
      expectedTargetGenerationId: quote.targetGenerationId,
      expectedQuoteGenerationId: quote.quoteGenerationId,
      nowSec,
    }),
    ...deploymentIssues(profile),
  ];
  if (!isDexMeasuredExecutionTargetScoreEligible(quote.quotedTarget)) issues.push("activation-pending");
  if (issues.length > 0) return { issues };
  try {
    return {
      profile: toDexMeasuredExecutionPublicProfile(profile, {
        ...(quote.observationHistory ? { observationHistory: quote.observationHistory } : {}),
      }),
    };
  } catch {
    return { issues: ["invalid-observation-history"] };
  }
}

function mapValidationGate(issues: readonly string[]): DexExecutionCapabilityGate["reason"] {
  if (issues.includes("stale-observation")) return "stale-observation";
  if (issues.some((issue) => issue.includes("generation-mismatch"))) return "generation-mismatch";
  if (issues.some((issue) => issue.includes("endpoint-") || issue.includes("deployment-"))) {
    return "deployment-code-mismatch";
  }
  return "invalid-observation";
}

function currentMeasuredTargetIds(poolsByStablecoin: ReadonlyMap<string, readonly PoolEntry[]>): Set<string> {
  return new Set(
    [...poolsByStablecoin.values()].flatMap((pools) =>
      pools.flatMap((pool) => {
        const targetIds = pool.extra?.measuredExecutionTargets?.map((target) => target.targetId) ?? [];
        const targetId = pool.extra?.measuredExecutionTarget?.targetId;
        return targetId ? [...targetIds, targetId] : targetIds;
      }),
    ),
  );
}

function physicalPoolKey(stablecoinId: string, chain: string, poolId: string): string {
  return `${stablecoinId}:${chain.toLowerCase()}:${canonicalExitRouteScopedId(chain, poolId)}`;
}

/** Listed pools this run's bounded identity probe did not read, so nothing current contradicts a fresh quote. */
function isProbeDeferredPool({ extra }: PoolEntry): boolean {
  return extra?.measuredExecutionTargetDeferred === true && extra.measuredExecutionTarget === undefined &&
    extra.executionCapabilityGate?.reason !== "invalid-observation";
}

/**
 * The quoted target as this run sees it: the listed pool's size and both tokens' prices now. Null when a price is
 * missing: nothing current then supports the older quote.
 */
function currentDeferredTarget(
  target: DexMeasuredExecutionTarget,
  pool: PoolEntry,
  currentPriceById: ReadonlyMap<string, number> | undefined,
): DexMeasuredExecutionTarget | null {
  const priceIn = currentPriceById?.get(target.tokenIn.trackedAssetId ?? "");
  const priceOut = currentPriceById?.get(target.tokenOut.trackedAssetId ?? "");
  if (priceIn === undefined || priceOut === undefined) return null;
  return {
    ...target,
    retainedTvlUsd: pool.tvlUsd,
    retainedPoolPriceUsd: priceIn,
    tokenIn: { ...target.tokenIn, referencePriceUsd: priceIn },
    tokenOut: { ...target.tokenOut, referencePriceUsd: priceOut },
  };
}

function currentPhysicalPoolKeys(poolsByStablecoin: ReadonlyMap<string, readonly PoolEntry[]>): Set<string> {
  return new Set(
    [...poolsByStablecoin.entries()].flatMap(([stablecoinId, pools]) =>
      pools.flatMap((pool) => {
        if (isProbeDeferredPool(pool)) return [];
        const packetTargets = pool.extra?.measuredExecutionTargets ?? [];
        const target = pool.extra?.measuredExecutionTarget;
        const physicalPoolIds = [
          pool.poolId,
          pool.extra?.measuredExecutionPhysicalPoolId,
          ...packetTargets.map((measuredTarget) => measuredTarget.poolId),
          ...(target ? [target.poolId] : []),
        ].filter((poolId): poolId is string => Boolean(poolId));
        return [...new Set(physicalPoolIds)].map((poolId) => physicalPoolKey(stablecoinId, pool.chain, poolId));
      }),
    ),
  );
}

function isMatureFreshCurveQuote(
  quote: LoadedDexMeasuredQuote,
  nowSec: number,
  adapterProfileId: string,
  minCompleteCycles: number,
  minSuccessfulObservations: number,
): boolean {
  const history = quote.observationHistory;
  if (
    quote.quotedTarget.adapterProfileId !== adapterProfileId ||
    history == null
  ) return false;
  return isMatureFreshCurveHistory(
    history,
    nowSec,
    minCompleteCycles,
    minSuccessfulObservations,
  );
}

/**
 * Retain mature measured routes across a bounded shortlist rotation.
 *
 * The quote ledger already validates and freshness-bounds last-known-good
 * profiles. This projection keeps those profiles available to the route
 * compiler when their physical pool falls out of the next display/liquidity
 * shortlist. The returned pools are route-only: callers must not merge them
 * into aggregate TVL, volume, or V8 liquidity scoring.
 *
 * A listed pool that the hourly identity probe did not read keeps its route the
 * same way, from its newest or an older quote, while that quote still matches the
 * pool's current TVL and both tokens' current prices. A pool the probe read and
 * refused does not in that run; the refusal is not stored for later runs.
 */
export function buildDexMeasuredExecutionRetainedRoutePools(input: {
  poolsByStablecoin: ReadonlyMap<string, readonly PoolEntry[]>;
  evidence: LoadedDexMeasuredQuoteEvidence | null;
  nowSec: number;
  rejectsQuotedTarget?: (
    target: DexMeasuredExecutionTarget,
    history?: LoadedDexMeasuredQuote["observationHistory"],
    selectedQuoteGenerationId?: string,
  ) => boolean;
  /** This run's USD price per tracked asset. Without it no probe-deferred pool keeps a route. */
  currentPriceById?: ReadonlyMap<string, number>;
  onDeferredPriceMismatch?: (target: DexMeasuredExecutionTarget) => void;
}): DexMeasuredExecutionRetainedRoutePools {
  const retained = new Map<string, PoolEntry[]>();
  if (!input.evidence) return retained;

  const currentTargetIds = currentMeasuredTargetIds(input.poolsByStablecoin);
  const currentPoolKeys = currentPhysicalPoolKeys(input.poolsByStablecoin);
  const deferredPools = new Map([...input.poolsByStablecoin].flatMap(([stablecoinId, pools]) =>
    pools.filter(isProbeDeferredPool).map((pool) => [physicalPoolKey(stablecoinId, pool.chain, pool.poolId), pool] as const)));
  const retainedPoolKeys = new Set<string>();
  const entries = [...input.evidence.byTargetId.entries()].sort(([left], [right]) => left.localeCompare(right));

  const curvePackets = new Map<
    string,
    Array<{
      targetId: string;
      quote: LoadedDexMeasuredQuote;
      profile: DexMeasuredExecutionProfile;
    }>
  >();
  for (const [targetId, quote] of entries) {
    const target = quote.quotedTarget;
    if (
      currentTargetIds.has(targetId) ||
      quote.resolution !== "last-known-good" ||
      quote.status !== "measured" ||
      target.adapterProfileId !== CURVE_STABLESWAP_ADAPTER_PROFILE_ID ||
      !input.poolsByStablecoin.has(target.stablecoinId)
    ) {
      continue;
    }
    const profile = materializeDexMeasuredQuoteProfile(quote);
    if (profile == null) continue;
    const key = [
      target.stablecoinId,
      profile.chain.toLowerCase(),
      canonicalExitRouteScopedId(profile.chain, profile.poolId),
      profile.targetGenerationId,
      profile.quoteGenerationId,
      profile.blockNumber,
      profile.tokenIn.address,
    ].join("|");
    const packet = curvePackets.get(key) ?? [];
    packet.push({ targetId, quote, profile });
    curvePackets.set(key, packet);
  }

  for (const packet of curvePackets.values()) {
    if (packet.length !== 2) continue;
    const targets = packet.map(({ quote }) => quote.quotedTarget);
    const measuredProfiles = packet.map(({ profile }) => profile);
    if (
      targets.some(
        (target) =>
          target.adapterProfileId !== CURVE_STABLESWAP_ADAPTER_PROFILE_ID ||
          target.stablecoinId !== targets[0]!.stablecoinId ||
          target.poolId !== targets[0]!.poolId ||
          !resolveCurveStableSwapTokenIndices(target).ok,
      ) ||
      new Set(targets.map((target) => target.tokenOut.address)).size !== 2 ||
      new Set(measuredProfiles.map((profile) => profile.tokenIn.address)).size !== 1 ||
      new Set(measuredProfiles.map((profile) => profile.tokenOut.address)).size !== 2
    ) {
      continue;
    }
    const issues = packet.flatMap(({ quote }, index) => [
      ...validateDexMeasuredExecutionProfile({
        profile: measuredProfiles[index],
        quotedTarget: quote.quotedTarget,
        currentTarget: quote.quotedTarget,
        expectedTargetGenerationId: quote.targetGenerationId,
        expectedQuoteGenerationId: quote.quoteGenerationId,
        nowSec: input.nowSec,
      }),
      ...deploymentIssues(measuredProfiles[index]!),
    ]);
    if (issues.length > 0) continue;

    const profile = measuredProfiles[0]!;
    const stablecoinId = targets[0]!.stablecoinId;
    const poolKey = physicalPoolKey(stablecoinId, profile.chain, profile.poolId);
    if (currentPoolKeys.has(poolKey) || retainedPoolKeys.has(poolKey) ||
      packet.some(({ quote }) => input.rejectsQuotedTarget?.(quote.quotedTarget, quote.observationHistory, quote.quoteGenerationId))) continue;
    if (packet.some(({ quote }) => !isMatureFreshCurveQuote(
      quote,
      input.nowSec,
      CURVE_STABLESWAP_ADAPTER_PROFILE_ID,
      CURVE_STABLESWAP_MIN_COMPLETE_CYCLES,
      CURVE_STABLESWAP_MIN_SUCCESSFUL_OBSERVATIONS,
    ))) continue;
    retainedPoolKeys.add(poolKey);
    const pools = retained.get(stablecoinId) ?? [];
    pools.push({
      poolId: profile.poolId,
      project: profile.protocol,
      chain: profile.chain,
      tvlUsd: Math.min(...measuredProfiles.map((candidate) => candidate.retainedTvlUsdAtQuote)),
      symbol: `${profile.tokenIn.symbol}-${measuredProfiles.map((candidate) => candidate.tokenOut.symbol).join("/")}`,
      volumeUsd1d: 0,
      poolType: "curve-stableswap-measured-retained",
      source: "dl",
      price: profile.tokenIn.referencePriceUsd,
      extra: {
        measuredExecutionTargets: targets,
        measuredExecutions: packet.map(({ quote }, index) =>
          toDexMeasuredExecutionPublicProfile(measuredProfiles[index]!, {
            observationHistory: quote.observationHistory!,
          })
        ),
        measuredExecutionPhysicalPoolId: profile.poolId,
        measuredExecutionDiagnostics: packet.map(({ targetId, quote }) => ({
          adapterProfileId: quote.quotedTarget.adapterProfileId,
          targetId,
          detail: `route-retained-after:${quote.latestFailureReason ?? "shortlist-rotation"}`,
        })),
      },
    });
    retained.set(stablecoinId, pools);
  }

  for (const [targetId, quote] of entries) {
    const target = quote.quotedTarget;
    const poolKey = physicalPoolKey(target.stablecoinId, target.chain, target.poolId);
    const deferredPool = deferredPools.get(poolKey);
    if (
      currentTargetIds.has(targetId) ||
      (quote.resolution !== "last-known-good" && !deferredPool) ||
      quote.status !== "measured" ||
      !input.poolsByStablecoin.has(target.stablecoinId)
    ) {
      continue;
    }
    if (
      target.adapterProfileId !== "uniswap-v3-quoter-v2" &&
      target.adapterProfileId !== "pancakeswap-v3-quoter-v2" &&
      target.adapterProfileId !== "aerodrome-slipstream-quoter-v2" &&
      target.adapterProfileId !== FLUID_DEX_ADAPTER_PROFILE_ID &&
      target.adapterProfileId !== CURVE_STABLESWAP_NG_ADAPTER_PROFILE_ID
    ) {
      continue;
    }
    const profile = materializeDexMeasuredQuoteProfile(quote);
    if (profile === null) continue;
    if (
      profile.adapterProfileId !== CURVE_STABLESWAP_NG_ADAPTER_PROFILE_ID &&
      !isDexMeasuredExecutionDeploymentScoreEligible(profile.adapterProfileId, profile.chain)
    ) continue;
    const currentTarget = deferredPool ? currentDeferredTarget(target, deferredPool, input.currentPriceById) : target;
    if (currentTarget === null) continue;
    const issues = [
      ...validateDexMeasuredExecutionProfile({
        profile,
        quotedTarget: target,
        currentTarget,
        expectedTargetGenerationId: quote.targetGenerationId,
        expectedQuoteGenerationId: quote.quoteGenerationId,
        nowSec: input.nowSec,
      }),
      ...deploymentIssues(profile),
    ];
    if (deferredPool && issues.includes("token-reference-price-mismatch")) input.onDeferredPriceMismatch?.(target);
    if (issues.length > 0) continue;

    if (currentPoolKeys.has(poolKey) || retainedPoolKeys.has(poolKey) ||
      !hasCurveFiatMarketValuation(target, target.capturedAt) ||
      input.rejectsQuotedTarget?.(target, quote.observationHistory, quote.quoteGenerationId)) continue;
    const historyMature =
      target.adapterProfileId === CURVE_STABLESWAP_NG_ADAPTER_PROFILE_ID
        ? isMatureFreshCurveQuote(
            quote,
            input.nowSec,
            CURVE_STABLESWAP_NG_ADAPTER_PROFILE_ID,
            CURVE_STABLESWAP_NG_MIN_COMPLETE_CYCLES,
            CURVE_STABLESWAP_NG_MIN_SUCCESSFUL_OBSERVATIONS,
          )
        : isDexMeasuredExecutionObservationHistoryMature(quote.observationHistory);
    if (!historyMature) continue;
    retainedPoolKeys.add(poolKey);
    const pools = retained.get(target.stablecoinId) ?? [];
    const measuredExtra: PoolEntry["extra"] = {
      measuredExecutionTarget: target,
      measuredExecution: toDexMeasuredExecutionPublicProfile(profile, {
        observationHistory: quote.observationHistory,
      }),
      measuredExecutionPhysicalPoolId: profile.poolId,
      measuredExecutionDiagnostic: {
        adapterProfileId: target.adapterProfileId,
        targetId,
        detail: `route-retained-after:${quote.latestFailureReason ?? "shortlist-rotation"}`,
      },
    };
    // A deferred pool keeps its own listed row, so its route id is the one a normal join publishes.
    pools.push(deferredPool ? {
      ...deferredPool,
      extra: { ...deferredPool.extra, executionCapabilityGate: undefined, ...measuredExtra },
    } : {
      poolId: profile.poolId,
      project: profile.protocol,
      chain: profile.chain,
      tvlUsd: profile.retainedTvlUsdAtQuote,
      symbol: `${profile.tokenIn.symbol}-${profile.tokenOut.symbol}`,
      volumeUsd1d: 0,
      poolType:
        profile.adapterProfileId === "pancakeswap-v3-quoter-v2"
          ? "pancakeswap-v3-measured-retained"
          : profile.adapterProfileId === "aerodrome-slipstream-quoter-v2"
            ? "aerodrome-slipstream-measured-retained"
            : profile.adapterProfileId === FLUID_DEX_ADAPTER_PROFILE_ID
              ? "fluid-dex-measured-retained"
              : profile.adapterProfileId === CURVE_STABLESWAP_NG_ADAPTER_PROFILE_ID
                ? "curve-stableswap-ng-measured-retained"
                : "uniswap-v3-measured-retained",
      source:
        profile.adapterProfileId === "uniswap-v3-quoter-v2" ||
        profile.adapterProfileId === CURVE_STABLESWAP_NG_ADAPTER_PROFILE_ID
          ? "dl"
          : "direct_api",
      price: profile.tokenIn.referencePriceUsd,
      extra: measuredExtra,
    });
    retained.set(target.stablecoinId, pools);
  }

  return retained;
}

export function joinDexMeasuredExecutionEvidence(input: {
  poolsByStablecoin: Map<string, PoolEntry[]>;
  evidence: LoadedDexMeasuredQuoteEvidence | null;
  nowSec: number;
  rejectsQuotedTarget?: (
    target: DexMeasuredExecutionTarget,
    history?: LoadedDexMeasuredQuote["observationHistory"],
    selectedQuoteGenerationId?: string,
  ) => boolean;
  onCurveFiatValuationRejected?: (target: DexMeasuredExecutionTarget) => void;
}): DexMeasuredExecutionJoinDiagnostics {
  const diagnostics: DexMeasuredExecutionJoinDiagnostics = {
    targetCount: 0,
    measuredCount: 0,
    lastKnownGoodCount: 0,
    gatedCount: 0,
    failuresByReason: {},
    quoteGenerationId: input.evidence?.quoteGenerationId ?? null,
    targetGenerationId: input.evidence?.targetGenerationId ?? null,
  };
  for (const pools of input.poolsByStablecoin.values()) {
    for (const pool of pools) {
      const packetTargets = pool.extra?.measuredExecutionTargets;
      if (packetTargets && packetTargets.length > 0) {
        diagnostics.targetCount += packetTargets.length;
        pool.extra = { ...(pool.extra ?? {}) };
        delete pool.extra.measuredExecutions;
        delete pool.extra.measuredExecutionProfiles;
        pool.extra.measuredExecutionPhysicalPoolId = packetTargets[0]!.poolId;
        const failPacket = (
          reason: DexExecutionCapabilityGate["reason"],
          detail?: string,
          validationIssues?: readonly DexMeasuredExecutionValidationReason[],
        ) => {
          pool.extra!.measuredExecutionDiagnostics = packetTargets.map((target) => ({
            adapterProfileId: target.adapterProfileId,
            targetId: target.targetId,
            ...(detail ? { detail: detail.slice(0, 300) } : {}),
          }));
          diagnostics.gatedCount += packetTargets.length;
          for (const target of packetTargets) {
            increment(diagnostics.failuresByReason, `${target.adapterProfileId}:${reason}`);
          }
          applyDexMeasuredExecutionGate(pool, reason, validationIssues);
        };
        const packetPolicyValid =
          packetTargets.length === 2 &&
          packetTargets.every(
            (target) =>
              target.adapterProfileId === CURVE_STABLESWAP_ADAPTER_PROFILE_ID &&
              target.stablecoinId === packetTargets[0]!.stablecoinId &&
              target.poolId === packetTargets[0]!.poolId &&
              resolveCurveStableSwapTokenIndices(target).ok,
          ) &&
          new Set(packetTargets.map((target) => target.tokenOut.address)).size === 2;
        if (!packetPolicyValid) {
          failPacket("invalid-observation", "invalid-atomic-direction-packet");
          continue;
        }
        if (!input.evidence) {
          failPacket("quote-missing");
          continue;
        }
        const packet = packetTargets.map((target) => ({
          target,
          quote: input.evidence!.byTargetId.get(target.targetId),
          profile: null as DexMeasuredExecutionProfile | null,
        }));
        if (packet.some(({ quote }) => !quote)) {
          failPacket("quote-missing", "atomic-direction-missing");
          continue;
        }
        for (const entry of packet) {
          entry.profile = entry.quote ? materializeDexMeasuredQuoteProfile(entry.quote) : null;
        }
        if (packet.some(({ quote, profile }) => quote!.status !== "measured" || !profile)) {
          const failureReasons = packet.map(
            ({ quote }) => quote!.failureReason?.trim() || "profile-missing",
          );
          failPacket(
            quoteFailureGateReason(failureReasons),
            packet
              .map(({ target }, index) => `${target.targetId}:${failureReasons[index]}`)
              .join(","),
          );
          continue;
        }
        const packetIssues = packet.map(({ target, quote, profile }) => ({
          generic: validateDexMeasuredExecutionProfile({
            profile,
            quotedTarget: quote!.quotedTarget,
            currentTarget: target,
            expectedTargetGenerationId: quote!.targetGenerationId,
            expectedQuoteGenerationId: quote!.quoteGenerationId,
            nowSec: input.nowSec,
          }),
          adapter: deploymentIssues(profile!),
        }));
        const genericIssues = packetIssues.flatMap(({ generic }) => generic);
        const issues = packetIssues.flatMap(({ generic, adapter }) => [...generic, ...adapter]);
        if (issues.length > 0) {
          failPacket(mapValidationGate(issues), issues.join(","), genericIssues);
          continue;
        }
        const profiles = packet.map(({ profile }) => profile!);
        if (
          new Set(profiles.map((profile) => profile.quoteGenerationId)).size !== 1 ||
          new Set(profiles.map((profile) => profile.targetGenerationId)).size !== 1 ||
          new Set(profiles.map((profile) => profile.blockNumber)).size !== 1 ||
          new Set(profiles.map((profile) => profile.poolId)).size !== 1 ||
          new Set(profiles.map((profile) => profile.tokenIn.address)).size !== 1
        ) {
          failPacket("generation-mismatch", "atomic-direction-generation-mismatch");
          continue;
        }
        if (packet.some(({ quote }) => input.rejectsQuotedTarget?.(quote!.quotedTarget, quote!.observationHistory, quote!.quoteGenerationId))) {
          failPacket("invalid-observation", DEX_MEASURED_CLOSURE_VALUATION_UNAVAILABLE);
          continue;
        }
        pool.extra.measuredExecutions = packet.map(({ quote, profile }) =>
          toDexMeasuredExecutionPublicProfile(profile!, {
            ...(quote!.observationHistory ? { observationHistory: quote!.observationHistory } : {}),
          })
        );
        pool.extra.measuredExecutionPhysicalPoolId = profiles[0]!.poolId;
        pool.extra.measuredExecutionDiagnostics = packet.map(({ target, quote }) => ({
          adapterProfileId: target.adapterProfileId,
          targetId: target.targetId,
          ...(quote!.resolution === "last-known-good"
            ? { detail: `last-known-good-after:${quote!.latestFailureReason ?? "quote-missing"}` }
            : {}),
        }));
        if (pool.extra.executionCapabilityGate?.family === "measured-execution") {
          delete pool.extra.executionCapabilityGate;
        }
        diagnostics.measuredCount += packetTargets.length;
        diagnostics.lastKnownGoodCount += packet.filter(
          ({ quote }) => quote!.resolution === "last-known-good",
        ).length;
        continue;
      }
      const target = pool.extra?.measuredExecutionTarget;
      if (!target) continue;
      diagnostics.targetCount++;
      pool.extra = { ...(pool.extra ?? {}) };
      delete pool.extra.measuredExecution;
      delete pool.extra.measuredExecutionProfile;
      pool.extra.measuredExecutionPhysicalPoolId = target.poolId;
      const fail = (
        reason: DexExecutionCapabilityGate["reason"],
        detail?: string,
        validationIssues?: readonly DexMeasuredExecutionValidationReason[],
      ) => {
        applyDexMeasuredExecutionGate(pool, reason, validationIssues);
        pool.extra!.measuredExecutionDiagnostic = {
          adapterProfileId: target.adapterProfileId,
          targetId: target.targetId,
          ...(detail ? { detail: detail.slice(0, 300) } : {}),
        };
        diagnostics.gatedCount++;
        increment(diagnostics.failuresByReason, `${target.adapterProfileId}:${reason}`);
      };
      const fiatMarketAssetId = getCurveFiatMarketAssetId(target);
      const failCurveFiatValuation = () => {
        input.onCurveFiatValuationRejected?.(target);
        fail("invalid-observation", DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE);
      };
      const quote = input.evidence?.byTargetId.get(target.targetId);
      if (!quote) {
        if (fiatMarketAssetId) failCurveFiatValuation();
        else fail("quote-missing");
        continue;
      }
      const profile = materializeDexMeasuredQuoteProfile(quote);
      if (quote.status !== "measured" || !profile) {
        if (fiatMarketAssetId &&
          (quote.failureReason === DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE ||
            !hasCurveFiatMarketValuation(quote.quotedTarget, quote.quotedTarget.capturedAt))) {
          failCurveFiatValuation();
          continue;
        }
        fail(
          quoteFailureGateReason([quote.failureReason]),
          quote.failureReason?.trim() || undefined,
        );
        continue;
      }
      if (fiatMarketAssetId && (
        !hasQuotedCurveFiatMarketValuation(quote.quotedTarget, profile) ||
        input.nowSec - profile.quotedAt > DEX_MEASURED_FRESHNESS_MAX_SEC
      )) {
        failCurveFiatValuation();
        continue;
      }
      let comparisonTarget = target;
      // The current target keeps its stage capture clock; judge its mark at consumption.
      if (fiatMarketAssetId && !hasCurveFiatMarketValuation(target, target.capturedAt, input.nowSec)) {
        // The stage can still carry an FX estimate when the admitted market mark disappears.
        const leg = target.tokenIn.trackedAssetId === fiatMarketAssetId ? "tokenIn" : "tokenOut";
        comparisonTarget = {
          ...target,
          [leg]: { ...target[leg], referencePriceUsd: profile[leg].referencePriceUsd },
          ...(leg === "tokenIn" ? { retainedPoolPriceUsd: profile.retainedPoolPriceUsdAtQuote } : {}),
        };
      }
      const genericIssues = validateDexMeasuredExecutionProfile({
        profile,
        quotedTarget: quote.quotedTarget,
        currentTarget: comparisonTarget,
        expectedTargetGenerationId: quote.targetGenerationId,
        expectedQuoteGenerationId: quote.quoteGenerationId,
        nowSec: input.nowSec,
      });
      const adapterIssues = deploymentIssues(profile);
      const issues = [...genericIssues, ...adapterIssues];
      if (issues.length > 0) {
        fail(mapValidationGate(issues), issues.join(","), genericIssues);
        continue;
      }
      if (input.rejectsQuotedTarget?.(quote.quotedTarget, quote.observationHistory, quote.quoteGenerationId)) {
        fail("invalid-observation", DEX_MEASURED_CLOSURE_VALUATION_UNAVAILABLE);
        continue;
      }
      pool.extra.measuredExecution = toDexMeasuredExecutionPublicProfile(profile, {
        ...(quote.observationHistory ? { observationHistory: quote.observationHistory } : {}),
      });
      const lastKnownGoodDetail =
        quote.resolution === "last-known-good"
          ? `last-known-good-after:${quote.latestFailureReason ?? "quote-missing"}`
          : undefined;
      const activationPending = !isDexMeasuredExecutionTargetScoreEligible(target);
      if (activationPending) {
        pool.extra.executionCapabilityGate = gate("activation-pending");
        pool.extra.measuredExecutionDiagnostic = {
          adapterProfileId: target.adapterProfileId,
          targetId: target.targetId,
          detail: ["shadow-score-ineligible", lastKnownGoodDetail].filter(Boolean).join(","),
        };
        diagnostics.measuredCount++;
        if (quote.resolution === "last-known-good") diagnostics.lastKnownGoodCount++;
        diagnostics.gatedCount++;
        increment(diagnostics.failuresByReason, `${target.adapterProfileId}:activation-pending`);
        continue;
      }
      if (pool.extra.executionCapabilityGate?.family === "measured-execution") {
        delete pool.extra.executionCapabilityGate;
      }
      pool.extra.measuredExecutionDiagnostic = {
        adapterProfileId: target.adapterProfileId,
        targetId: target.targetId,
        ...(lastKnownGoodDetail ? { detail: lastKnownGoodDetail } : {}),
      };
      diagnostics.measuredCount++;
      if (quote.resolution === "last-known-good") diagnostics.lastKnownGoodCount++;
    }
  }
  return diagnostics;
}

export function releaseDexMeasuredExecutionProofFields(pools: readonly PoolEntry[]): void {
  for (const pool of pools) {
    if (!pool.extra) continue;
    delete pool.extra.measuredExecutionTarget;
    delete pool.extra.measuredExecutionTargets;
    delete pool.extra.measuredExecutionProfile;
    delete pool.extra.measuredExecutionProfiles;
    delete pool.extra.measuredExecutionDiagnostic;
    delete pool.extra.measuredExecutionDiagnostics;
  }
}

export function stripDexMeasuredExecutionInternalFields(pools: readonly PoolEntry[]): void {
  releaseDexMeasuredExecutionProofFields(pools);
  for (const pool of pools) {
    if (!pool.extra) continue;
    if (pool.extra.measuredExecution != null && pool.extra.measuredExecutionPhysicalPoolId != null) {
      pool.verifiedMeasuredPhysicalPoolId = pool.extra.measuredExecutionPhysicalPoolId;
    }
    delete pool.extra.measuredExecutions;
    delete pool.extra.measuredExecutionPhysicalPoolId;
    delete pool.extra.measuredExecutionTargetDeferred;
  }
}
