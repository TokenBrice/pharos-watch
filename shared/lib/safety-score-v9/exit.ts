import { resolveChainId } from "../../types/chain-identity";
import { redemptionAllInCostBps } from "../exit-route-capacity-point";
import type { V9ReasonCode, V9ValidatedPolicyEnvelope } from "../../types/safety-score-v9";
import {
  PHYSICAL_DELIVERY_CAPACITY_POLICY_RULE_ID,
  type V9AssetFactsBase,
  type V9ExitRouteFactV2,
  type V9FactStatusV2,
  type V9FactGapV3,
} from "../../types/safety-score-v9-facts";
import type { ExitExecutionCertificate, ExitRouteObservationHistory, PhysicalToUsdTrace, ExitRouteCapacityEvidenceTier } from "../../types/exit-route";
import type { V9CauseContribution, V9ConfidenceDimensions, V9EvidenceCause } from "../../types/safety-score-v9-causes";
import type {
  RedemptionAccessModel,
  RedemptionExecutionModel,
  RedemptionOutputAssetType,
  RedemptionSettlementModel,
} from "../../types/redemption";
import type { RedemptionRouteSuspension } from "../../types/redemption";
import {
  blendExitCapacityComponent,
  firstPositiveExitBreakpointValue,
  hasMaterialExitCapacity,
  interpolateExitBreakpointScore,
  resolveExitDelayBandMultiplier,
  resolveExitScoringRequest,
  resolveExitThresholdBandMultiplier,
} from "../exit-route-scoring";
import { exitRawUsd, exitUsdBoundary } from "./exit-execution-units";
import { clampScore, roundTo } from "../math";
import { SCORE_EPSILON } from "./backing-primitives";
import { assertV9ValidatedPolicyEnvelope, unknownQuality } from "./policy";
import { resolveV9StatusCauses, v9ScoringDisposition } from "./control-primitives";
import { compareText, domainDigest, uniqueSorted } from "./primitives";
import { admitExitExecutionCertificate, exitExecutionInputGenerationId, resolveExitExecutionBoundPoint } from "./exit-execution";

export type V9ExitAccess = RedemptionAccessModel;
export type V9ExitSettlement = RedemptionSettlementModel;
export type V9ExitCapacityScoringHorizon = "immediate" | "daily" | "queued" | "eventual" | "unknown";
export type V9ExitExecution = RedemptionExecutionModel;
export type V9ExitOutputQuality = RedemptionOutputAssetType;
export type V9ExitHolderEligibility =
  | "any-holder"
  | "verified-customer"
  | "verified-customer-neutral"
  | "whitelisted-primary"
  | "pre-incident-holder"
  | "issuer-discretionary"
  | "unknown";

export interface V9ExitStressRequest {
  requestedNotionalUsd: number;
  maxCostBps: number;
  comparisonWindowSec: number;
  /** Supply-relative materiality denominator, before the stress floor. */
  rawSupplyRequestUsd: number;
  supplyObservedAtSec?: number | null;
  sizingUncertaintyReason?: "missing-supply" | "stale-supply" | "unusable-supply" | null;
}

export interface V9ExitCapacityPoint {
  requestedNotionalUsd: number;
  maxCostBps: number;
  executableUsd: number;
  completionRatio: number;
  executionCostBps: number;
  allInCostBps?: number;
}

export interface V9ExitEvaluationRoute {
  retainsInputExposure?: true;
  routeSuspension?: RedemptionRouteSuspension;
  status?: V9FactStatusV2;
  factorStatuses?: V9ExitRouteFactV2["factorStatuses"];
  gaps?: readonly V9FactGapV3[];
  capacityEvidenceTier?: ExitRouteCapacityEvidenceTier;
  routeKey: string;
  routeId: V9ExitRouteFactV2["routeId"];
  lane: "dex" | "redemption";
  routeFamily: "dex-amm" | "dex-orderbook" | "issuer-redemption" | "protocol-redemption" | "eventual-redemption";
  applicability: "required" | "not-applicable" | "unresolved";
  settlementBoundUnproven: boolean;
  observationState: "known" | "missing" | "stale" | "unsupported" | "bounded-unknown";
  scoreEligible: boolean;
  coverageClass: "exact-complete" | "exact-lower-bound" | "modelled-terms-lower-bound" | "diagnostic";
  evidenceKind: string;
  /** Reviewed fee disclosure without a same-notional execution cost bound. */
  feeEvidence?: "undisclosed-reviewed" | "disclosed-unquantified" | null;
  observationConfidence: "high" | "medium" | "low" | "unknown";
  modelConfidence: "high" | "medium" | "low" | "unknown";
  observationHistory?: ExitRouteObservationHistory | null;
  access: V9ExitAccess;
  holderEligibility: V9ExitHolderEligibility;
  capacityScoringHorizon: V9ExitCapacityScoringHorizon;
  settlement: V9ExitSettlement;
  settlementDelaySec: number;
  queueDepthUsd: number | null;
  dailyLimitUsd: number | null;
  minRedeemUsd: number | null;
  execution: V9ExitExecution;
  outputQuality: V9ExitOutputQuality;
  outputAssetKeys?: readonly string[];
  outputResolved: boolean;
  outputValueRetention: number;
  unboundedDeliveryCap?: number;
  physicalToUsd?: PhysicalToUsdTrace;
  executionModelId?: string;
  executionCertificate?: ExitExecutionCertificate;
  capacityCurve: readonly V9ExitCapacityPoint[];
  failureDomains: readonly string[];
  physicalResourceKeys: readonly string[];
}

export interface V9ExitRouteTrace {
  routeSuspension?: RedemptionRouteSuspension;
  cause: V9EvidenceCause | null;
  causeGapIds: readonly string[];
  scoringDisposition: V9CauseContribution["scoringDisposition"];
  effectiveScoringWeight: number;
  confidenceDimensions: V9ConfidenceDimensions | null;
  capacityEvidenceTier: ExitRouteCapacityEvidenceTier;
  rawSameNotionalCostBps: number | null;
  testedInput?: { inputCapacityUsd: number; testedNotionalUsd: number };
  costEvidence?: "measured" | "upper-bound";
  supportedComponentCeiling: number | null;
  factorContributions?: Readonly<Record<string, V9CauseContribution>>;
  routeKey: string;
  routeId: V9ExitEvaluationRoute["routeId"];
  lane: V9ExitEvaluationRoute["lane"];
  routeFamily: V9ExitEvaluationRoute["routeFamily"];
  feeEvidence?: V9ExitEvaluationRoute["feeEvidence"];
  observationConfidence: V9ExitEvaluationRoute["observationConfidence"];
  modelConfidence: V9ExitEvaluationRoute["modelConfidence"];
  observationHistory: ExitRouteObservationHistory | null;
  physicalToUsd?: PhysicalToUsdTrace;
  executionCertificate?: ExitExecutionCertificate;
  capacityScoringHorizon: V9ExitCapacityScoringHorizon;
  settlementDelaySec: number;
  queueDepthUsd: number | null;
  dailyLimitUsd: number | null;
  minRedeemUsd: number | null;
  score: number | null;
  included: boolean;
  exclusionReason: V9ReasonCode | null;
  capacityPoint: V9ExitCapacityPoint | null;
  components: {
    access: number | null;
    settlement: number | null;
    executionCertainty: number | null;
    capacity: number | null;
    outputAssetQuality: number | null;
    cost: number | null;
  } | null;
  confidenceFactor: number | null;
  capsApplied: readonly string[];
}

export interface V9ExitEvaluationResult {
  score: number | null;
  aggregationDisposition: "included" | "excluded-a-b" | "unavailable";
  causeGapIds: readonly string[];
  limitedEvidenceCauses: readonly ("A" | "C" | "U")[];
  supportedComponentKeys: readonly string[];
  /** v10.50: carried verified-empty ceiling when Exit is unavailable/excluded. */
  priorVerifiedEmptyExitCeiling?: V9AssetFactsBase["priorVerifiedEmptyExitCeiling"];
  stressRequest: V9ExitStressRequest | null;
  primaryRouteKey: string | null;
  diversificationRouteKey: string | null;
  diversificationBonus: number;
  reasons: readonly V9ReasonCode[];
  routes: readonly V9ExitRouteTrace[];
}

export function isV9NegligibleDexDiagnostic(route: V9ExitRouteTrace): boolean {
  return route.lane === "dex" && !route.included && route.capsApplied.includes("immaterial-executable-capacity");
}

/**
 * The pillar uses the clamped supply share continuously. The observation grid
 * sizes producer measurements, not the liability the holder needs to exit.
 *
 * The request policy is read from the validated envelope, not from the shared
 * constant module: the policy JSON is the versioned artifact the deterministic
 * replay pins, and the constant module is CI-validated against it.
 */
export function selectV9ExitStressRequest(
  circulatingUsd: number | null,
  envelope: V9ValidatedPolicyEnvelope,
): V9ExitStressRequest {
  assertV9ValidatedPolicyEnvelope(envelope);
  const policy = envelope.policy.semantic.exit.stressRequest;
  const request = resolveExitScoringRequest("stress", circulatingUsd, policy)!;
  return {
    requestedNotionalUsd: request.requestedNotionalUsd,
    maxCostBps: request.maxCostBps,
    comparisonWindowSec: request.settlementHorizonSec,
    rawSupplyRequestUsd: circulatingUsd !== null && Number.isFinite(circulatingUsd) && circulatingUsd > 0
      ? Math.min(policy.capUsd, Math.max(policy.materialityFloorUsd, circulatingUsd * policy.supplyRatio))
      : policy.capUsd,
  };
}

function curveIssue(points: readonly V9ExitCapacityPoint[]): string | null {
  const seen = new Set<string>();
  const byCost = new Map<number, V9ExitCapacityPoint[]>();
  for (const point of points) {
    if (
      !Number.isFinite(point.requestedNotionalUsd) ||
      point.requestedNotionalUsd <= 0 ||
      !Number.isFinite(point.maxCostBps) ||
      point.maxCostBps < 0 ||
      !Number.isFinite(point.executableUsd) ||
      point.executableUsd < 0 ||
      point.executableUsd > point.requestedNotionalUsd + 0.01 ||
      Math.abs(point.completionRatio - point.executableUsd / point.requestedNotionalUsd) > 0.00001 ||
      !Number.isFinite(point.executionCostBps) ||
      point.executionCostBps < 0 ||
      (point.executableUsd > 0 && point.executionCostBps > point.maxCostBps)
    ) {
      return "invalid-capacity-point";
    }
    const key = `${point.maxCostBps}:${point.requestedNotionalUsd}`;
    if (seen.has(key)) return "duplicate-capacity-point";
    seen.add(key);
    // An explicit cost rejection is not a depth measurement. Keep the rung
    // for exact selection without treating it as a decrease in inventory.
    if (point.executableUsd === 0 && (point.allInCostBps ?? point.executionCostBps) > point.maxCostBps) continue;
    byCost.set(point.maxCostBps, [...(byCost.get(point.maxCostBps) ?? []), point]);
  }
  for (const costPoints of byCost.values()) {
    const ordered = [...costPoints].sort((left, right) => left.requestedNotionalUsd - right.requestedNotionalUsd);
    for (let index = 1; index < ordered.length; index += 1) {
      if (ordered[index]!.executableUsd + 0.01 < ordered[index - 1]!.executableUsd) {
        return "non-monotonic-capacity";
      }
    }
  }
  return null;
}

export function resolveV9ExitCapacityAtRequest(
  points: readonly V9ExitCapacityPoint[],
  request: V9ExitStressRequest,
): V9ExitCapacityPoint | null {
  return selectExitCapacityPoint(points, request)?.capacityPoint ?? null;
}

function selectExitCapacityPoint(points: readonly V9ExitCapacityPoint[], request: V9ExitStressRequest) {
  // A smaller measured point remains an executable lower bound at a larger request.
  if (points.length === 0 || curveIssue(points)) return null;
  const eligibleCosts = uniqueSorted(
    points.filter((point) => point.maxCostBps <= request.maxCostBps).map((point) => String(point.maxCostBps)),
  ).map(Number);
  let best: { capacityPoint: V9ExitCapacityPoint; sourcePoint: V9ExitCapacityPoint } | null = null;
  for (const maxCostBps of eligibleCosts) {
    const costPoints = points
      .filter((point) => point.maxCostBps === maxCostBps)
      .sort((left, right) => left.requestedNotionalUsd - right.requestedNotionalUsd);
    const exact = costPoints.find((point) => point.requestedNotionalUsd === request.requestedNotionalUsd);
    const lower = [...costPoints].reverse().find((point) => point.requestedNotionalUsd < request.requestedNotionalUsd);
    const sourcePoint = exact ?? lower ?? costPoints[0]!;
    const executableUsd = Math.min(request.requestedNotionalUsd, sourcePoint.executableUsd);
    const candidate = {
      requestedNotionalUsd: request.requestedNotionalUsd,
      maxCostBps,
      executableUsd,
      completionRatio: executableUsd / request.requestedNotionalUsd,
      executionCostBps: sourcePoint.executionCostBps,
    };
    if (
      best === null ||
      candidate.executableUsd > best.capacityPoint.executableUsd ||
      (candidate.executableUsd === best.capacityPoint.executableUsd && candidate.maxCostBps < best.capacityPoint.maxCostBps)
    ) {
      best = { capacityPoint: candidate, sourcePoint };
    }
  }
  return best;
}

/** Only sources that establish sell-side input units may publish an input test. */
export function testedExitInput(
  route: Pick<V9ExitEvaluationRoute, "routeId" | "lane" | "evidenceKind" | "physicalToUsd" | "executionModelId" | "executionCertificate">,
  source: Pick<V9ExitCapacityPoint, "requestedNotionalUsd" | "executableUsd" | "maxCostBps">,
): V9ExitRouteTrace["testedInput"] {
  // Composed DEX observations measure the intermediate token, not the holder’s input.
  if (route.physicalToUsd || route.routeId.startsWith("composed:")) return undefined;
  const testedNotionalUsd = source.requestedNotionalUsd;
  if (route.executionModelId) {
    const certificate = route.executionCertificate;
    const proof = certificate?.points.find((point) => point.certification !== "diagnostic" &&
      point.requestedNotionalUsd === testedNotionalUsd && point.maxCostBps === source.maxCostBps && point.executableUsd === source.executableUsd);
    if (!proof || !certificate) return undefined;
    const { decimals, unitValueUsd } = certificate.inputReference;
    const inputUsd = (units: string) => exitUsdBoundary(exitRawUsd(BigInt(units), decimals, unitValueUsd));
    const requested = inputUsd(proof.requestedRawInput);
    const executed = inputUsd(proof.executedRawInput);
    if (requested <= 0 || (executed === 0 && proof.executedRawInput !== "0")) return undefined;
    return { testedNotionalUsd: requested, inputCapacityUsd: executed };
  }
  return route.lane === "dex" && (route.evidenceKind === "reserve-based-amm-simulation" || route.evidenceKind === "measured-executable-depth")
    ? { testedNotionalUsd, inputCapacityUsd: source.executableUsd } : undefined;
}

function settlementDelayMultiplier(
  delaySec: number,
  bands: readonly { maxSec: number | null; multiplier: number }[],
): number {
  // An unmatched band means an unusable delay; the pillar zeroes the capacity
  // component rather than leaving it unpenalized.
  return resolveExitDelayBandMultiplier(delaySec, bands) ?? 0;
}

function descendingThresholdMultiplier(
  value: number,
  bands: readonly { threshold: number; multiplier: number }[],
): number {
  return resolveExitThresholdBandMultiplier(value, bands) ?? 1;
}

function queueServiceCapacityUsd(
  route: V9ExitEvaluationRoute,
  capacityPoint: V9ExitCapacityPoint,
): number {
  if (route.dailyLimitUsd !== null && route.dailyLimitUsd > 0) return route.dailyLimitUsd;
  return Math.max(
    capacityPoint.executableUsd,
    ...route.capacityCurve.map((point) => point.executableUsd),
  );
}

/**
 * Redemption families that may be eligible for discounted credit when the
 * route is not already score-eligible through the ordinary same-notional path.
 * Route family does not determine atomicity: protocol redemptions in particular
 * may be atomic and score-eligible, in which case they bypass this relaxation.
 */
const CREDITABLE_REDEMPTION_FAMILIES: readonly V9ExitEvaluationRoute["routeFamily"][] = [
  "issuer-redemption",
  "protocol-redemption",
  "eventual-redemption",
];

/**
 * The field subset the creditable-non-atomic-redemption rule reads.
 *
 * Two surfaces ask "does this route count?": the Exit pillar, over the
 * projected `V9ExitEvaluationRoute`, and the access-posture `primaryExit`
 * derivation, over the raw `V9ExitRouteFactV2`. They answered differently —
 * the posture counted only `scoreEligible` routes — so the same asset
 * published a scored issuer-redemption route alongside "Primary exit: None".
 * Both now adapt into this one shape so the families and the eligibility
 * conditions are named exactly once.
 */
export interface V9CreditableNonAtomicRedemptionInput {
  lane: "dex" | "redemption";
  routeFamily: V9ExitEvaluationRoute["routeFamily"];
  scoreEligible: boolean;
  observationState: V9ExitEvaluationRoute["observationState"];
  outputResolved: boolean;
  coverageClass: V9ExitEvaluationRoute["coverageClass"];
  evidenceKind: string;
  failureDomainCount: number;
}

/**
 * A route output is resolved when it is both observed and valued. Two surfaces
 * read this — the exit pillar's route projection and the access-posture
 * credited-route test — and they must never drift, so it lives here once. A
 * duplicated eligibility rule is exactly what let the posture publish
 * "Primary exit: None" against a scored redemption route before 9.25.
 */
export function isV9ExitRouteOutputResolved(output: {
  status: { observationState: V9FactStatusV2["observationState"] };
  valuation: unknown | null;
  sameNotionalEligible?: false;
}): boolean {
  return output.status.observationState === "known" && output.valuation !== null && output.sameNotionalEligible !== false;
}

/**
 * A documented, reliable, non-atomic redemption that earns discounted exit
 * credit rather than the atomic-only near-zero it used to score.
 *
 * The exit pillar historically scored anything but an atomic same-notional
 * DEX/redemption at near-zero, capping every well-backed T+1 redeemer and
 * regulated RWA fund at C/D/F regardless of how redeemable it actually is. The
 * ruled fix credits a redemption above zero when it is reviewed and reliable,
 * scaled down by settlement speed through the existing settlement component and
 * settlement-delay multiplier; the atomic same-notional path keeps its top tier.
 *
 * The reliability gate is load-bearing. Credit is confined to the reviewed
 * issuer-, protocol-, and eventual-redemption families and admitted only after
 * hard-gating on a known observation, a resolved output, non-diagnostic
 * coverage, at least one enumerated failure domain, and a documented,
 * live-reserve, or on-chain redemption evidence kind. This gate decides only
 * *eligibility* for discounted positive credit. Its capacity is a lower bound,
 * not an exhaustion measurement: modeled zero and submaterial lower bounds
 * remain gaps. Missing fee or settlement terms
 * are separately admitted with unknown subfactors and a bounded-recovery ceiling.
 */
export function isV9CreditableNonAtomicRedemption(
  route: V9CreditableNonAtomicRedemptionInput,
  envelope: V9ValidatedPolicyEnvelope,
): boolean {
  if (route.lane !== "redemption") return false;
  // This helper owns only the discounted-credit relaxation. Atomic and other
  // explicitly score-eligible protocol routes remain on the ordinary path.
  if (route.scoreEligible) return false;
  if (!CREDITABLE_REDEMPTION_FAMILIES.includes(route.routeFamily)) return false;
  if (route.observationState !== "known") return false;
  if (route.outputResolved !== true) return false;
  if (route.coverageClass === "diagnostic") return false;
  if (route.failureDomainCount === 0) return false;
  return envelope.policy.semantic.exit.scoreableEvidenceKinds.redemption.includes(route.evidenceKind);
}

function isCreditableNonAtomicRedemption(
  route: V9ExitEvaluationRoute,
  envelope: V9ValidatedPolicyEnvelope,
): boolean {
  return isV9CreditableNonAtomicRedemption(
    {
      lane: route.lane,
      routeFamily: route.routeFamily,
      scoreEligible: route.scoreEligible,
      observationState: route.observationState,
      outputResolved: route.outputResolved,
      coverageClass: route.coverageClass,
      evidenceKind: route.evidenceKind,
      failureDomainCount: route.failureDomains.length,
    },
    envelope,
  );
}

function hasBoundedTerms(route: V9ExitEvaluationRoute): boolean {
  return route.lane === "redemption" && route.observationState === "known" &&
    !route.executionModelId && (route.settlementBoundUnproven || hasUnquantifiedFee(route) ||
      (["cost", "settlement"] as const).some((key) => {
        const cause = routeCause(route, key).cause;
        return cause === "C" || cause === "U";
      }));
}

function routeExclusionReason(route: V9ExitEvaluationRoute, envelope: V9ValidatedPolicyEnvelope): V9ReasonCode | null {
  // Exact-channel cessation is neither a measured zero nor evidence about any other rail.
  if (route.routeSuspension) return null;
  if (route.applicability === "not-applicable") return null;
  // Missing/stale capacity backed by A/B remains diagnostic. Relief is not
  // admission, even when adjacent output or settlement metadata is incomplete.
  if (route.observationState !== "known" && routeCause(route).excluded) return "missing-runtime-route-evidence";
  if (route.applicability === "unresolved" || route.retainsInputExposure) return "missing-same-notional-route";
  if (route.executionModelId && (!route.executionCertificate || !route.scoreEligible || route.observationState !== "known")) {
    return "unsupported-same-notional-route";
  }
  if (route.physicalToUsd?.rejectionReason != null) return "missing-same-notional-route";
  if (route.settlementBoundUnproven && !hasBoundedTerms(route)) return "unproven-settlement-bound";
  if (route.outputResolved === false) return "unresolved-exit-output";
  if (route.observationState === "missing") {
    return "missing-runtime-route-evidence";
  }
  if (route.observationState !== "known" && route.observationState !== "stale") {
    return "unsupported-same-notional-route";
  }
  const creditableNonAtomic = isCreditableNonAtomicRedemption(route, envelope);
  if ((!route.scoreEligible || route.coverageClass === "diagnostic") && !creditableNonAtomic && !hasBoundedTerms(route)) {
    return "unsupported-same-notional-route";
  }
  const scoreable =
    route.lane === "dex"
      ? envelope.policy.semantic.exit.scoreableEvidenceKinds.dex
      : envelope.policy.semantic.exit.scoreableEvidenceKinds.redemption;
  if (!scoreable.includes(route.evidenceKind)) return "unsupported-same-notional-route";
  if (route.failureDomains.length === 0) return "unsupported-same-notional-route";
  return null;
}

function resolveIncludedRouteCapacity(
  route: V9ExitEvaluationRoute,
  request: V9ExitStressRequest,
  envelope: V9ValidatedPolicyEnvelope,
  includeDiagnosticZero = false,
):
  | { state: "included"; capacityPoint: V9ExitCapacityPoint; sourcePoint: V9ExitCapacityPoint; valuedExecutableUsd: number; costEvidence: "measured" | "upper-bound" }
  | { state: "excluded"; exclusionReason: V9ReasonCode | null }
  | { state: "incomparable" }
  | { state: "unsupported" } {
  if (route.routeSuspension) return { state: "excluded", exclusionReason: null };
  const exclusionReason = routeExclusionReason(route, envelope);
  if (exclusionReason !== null || route.applicability === "not-applicable") {
    return { state: "excluded", exclusionReason };
  }
  const proof = route.executionCertificate ? resolveExitExecutionBoundPoint(route.executionCertificate, request) : null;
  const certifiedPoint = proof && proof.certification !== "diagnostic"
    ? route.capacityCurve.find((point) => point.requestedNotionalUsd === proof.requestedNotionalUsd &&
        point.maxCostBps === proof.maxCostBps && point.executableUsd === proof.executableUsd &&
        point.executionCostBps === proof.executionCostBps)
    : undefined;
  const selected = route.executionModelId
    ? certifiedPoint ? selectExitCapacityPoint([certifiedPoint], request) : null
    : selectExitCapacityPoint(route.capacityCurve, route.physicalToUsd
      ? { ...request, maxCostBps: envelope.policy.semantic.exit.physicalToUsd.maxCostBps }
      : request);
  if (selected === null) return { state: "incomparable" };
  const { capacityPoint, sourcePoint } = selected;
  // Settlement relief and unknown terms cannot override a known budget veto.
  // Legacy facts lack the all-in field, so recheck the available lower bound.
  if (route.lane === "redemption" && !route.executionModelId && !route.physicalToUsd && capacityPoint.executableUsd > 0) {
    const unknownFee = sourcePoint.allInCostBps === undefined &&
      capacityPoint.executionCostBps === capacityPoint.maxCostBps;
    const cost = Math.max(sourcePoint.allInCostBps ?? 0, redemptionAllInCostBps(
      unknownFee ? 0 : capacityPoint.executionCostBps, route.outputValueRetention, capacityPoint.maxCostBps,
    ));
    if (cost > capacityPoint.maxCostBps || capacityPoint.executionCostBps > capacityPoint.maxCostBps) {
      return { state: "excluded", exclusionReason: "missing-same-notional-route" };
    }
    if (!unknownFee) capacityPoint.executionCostBps = cost;
  }
  // A modeled zero is not an exhaustion measurement. A missing settlement
  // bound also cannot turn a zero lower bound into executable recovery.
  if (capacityPoint.executableUsd === 0 && !isExhaustionMeasurement(route) && !includeDiagnosticZero) {
    return { state: "excluded", exclusionReason: route.settlementBoundUnproven
      ? "unproven-settlement-bound" : "missing-same-notional-route" };
  }
  if (
    !Number.isFinite(route.outputValueRetention) ||
    route.outputValueRetention < 0 ||
    route.outputValueRetention > 1 ||
    !Number.isFinite(route.settlementDelaySec) ||
    route.settlementDelaySec < 0
  ) {
    return { state: "unsupported" };
  }
  return {
    state: "included",
    capacityPoint, sourcePoint,
    // Explicit all-in quotes, certificates and physical-sale models quantify cost. Legacy curves
    // used the request ceiling as an unknown-cost sentinel; keep that evidence
    // distinction here rather than relabelling a measured boundary cost.
    costEvidence: hasUnquantifiedFee(route)
      ? "upper-bound"
      : sourcePoint.allInCostBps !== undefined || (route.executionModelId && proof) || route.physicalToUsd || capacityPoint.executionCostBps < request.maxCostBps
        ? "measured"
        : "upper-bound",
    valuedExecutableUsd:
      capacityPoint.executableUsd *
      route.outputValueRetention *
      staleObservationFactor(route, envelope),
  };
}

/**
 * Credit multiplier for a retained-but-expired observation. `known` routes are
 * unaffected (factor 1), so this is a no-op for every surface whose producer
 * window is current.
 */
function staleObservationFactor(
  route: V9ExitEvaluationRoute,
  envelope: V9ValidatedPolicyEnvelope,
): number {
  return route.observationState === "stale" && !routeCause(route).excluded
    ? envelope.policy.semantic.exit.staleObservationConfidenceFactor
    : 1;
}

export interface V9DistinctExitCapacity {
  includedRouteKeys: readonly string[];
  valuedExecutableUsd: number;
}

/** Exact resources identify one rail; issuer/protocol labels only correlate it. */
function supersededModeledRoutes(
  routes: readonly V9ExitEvaluationRoute[],
  request: V9ExitStressRequest,
  envelope: V9ValidatedPolicyEnvelope,
): Set<string> {
  const certified = new Map<V9ExitEvaluationRoute, number>();
  for (const route of routes) {
    if (!route.executionModelId || !route.executionCertificate || !route.scoreEligible ||
      route.observationState !== "known" || !route.outputResolved || routeExclusionReason(route, envelope) !== null) continue;
    const point = resolveExitExecutionBoundPoint(route.executionCertificate, request);
    if (point?.certification === "exact-complete") certified.set(route, point.requestedNotionalUsd);
  }
  const superseded = new Set<string>();
  if (certified.size === 0) return superseded;
  for (const route of routes) {
    if (route.executionModelId) continue;
    const modeledPoint = resolveV9ExitCapacityAtRequest(route.capacityCurve, request);
    if (modeledPoint === null) continue;
    // A complete receipt contradicts only the modeled amount it measured,
    // capped at today's ask. Smaller receipts and lower bounds compete on
    // score; overlapping resources are still valued once by the max merge.
    const requiredNotionalUsd = Math.min(request.requestedNotionalUsd, modeledPoint.executableUsd);
    for (const [certificate, measuredNotionalUsd] of certified) {
      if (measuredNotionalUsd >= requiredNotionalUsd &&
        certificate.lane === route.lane &&
        route.physicalResourceKeys.some((key) => !key.startsWith("issuer:") && !key.startsWith("protocol:") &&
          certificate.physicalResourceKeys.includes(key))) {
        superseded.add(route.routeKey);
        break;
      }
    }
  }
  return superseded;
}

/** Resolve distinct physical-resource capacity at an explicit stress request. */
export function resolveV9DistinctExitCapacity(
  routes: readonly V9ExitEvaluationRoute[],
  request: V9ExitStressRequest,
  envelope: V9ValidatedPolicyEnvelope,
): V9DistinctExitCapacity {
  assertV9ValidatedPolicyEnvelope(envelope);
  const superseded = supersededModeledRoutes(routes, request, envelope);
  const included = routes.flatMap((route) => {
    if (superseded.has(route.routeKey)) return [];
    const resolved = resolveIncludedRouteCapacity(route, request, envelope);
    return resolved.state !== "included"
      ? []
      : [
          {
            routeKey: route.routeKey,
            physicalResourceKeys: route.physicalResourceKeys,
            valuedExecutableUsd: resolved.valuedExecutableUsd,
          },
        ];
  });
  const groups: { physicalResourceKeys: Set<string>; valuedExecutableUsd: number }[] = [];
  for (const route of [...included].sort((left, right) => compareText(left.routeKey, right.routeKey))) {
    const overlapping = groups.filter((group) =>
      route.physicalResourceKeys.some((key) => group.physicalResourceKeys.has(key)),
    );
    if (overlapping.length === 0) {
      groups.push({
        physicalResourceKeys: new Set(route.physicalResourceKeys),
        valuedExecutableUsd: route.valuedExecutableUsd,
      });
      continue;
    }
    const merged = {
      physicalResourceKeys: new Set([
        ...route.physicalResourceKeys,
        ...overlapping.flatMap((group) => [...group.physicalResourceKeys]),
      ]),
      valuedExecutableUsd: Math.max(
        route.valuedExecutableUsd,
        ...overlapping.map((group) => group.valuedExecutableUsd),
      ),
    };
    for (const group of overlapping) groups.splice(groups.indexOf(group), 1);
    groups.push(merged);
  }
  return {
    includedRouteKeys: included.map((route) => route.routeKey).sort(),
    valuedExecutableUsd: groups.reduce((sum, group) => sum + group.valuedExecutableUsd, 0),
  };
}

/** Exhaustive measurements retain adverse force when stale; aging is not clearance. */
function isExhaustionMeasurement(route: V9ExitEvaluationRoute): boolean {
  return (route.observationState === "known" || route.observationState === "stale") &&
    route.scoreEligible &&
    route.outputResolved &&
    route.coverageClass === "exact-complete" &&
    route.evidenceKind !== "documented-terms";
}

function hasUnquantifiedFee(route: V9ExitEvaluationRoute): boolean {
  return route.feeEvidence === "undisclosed-reviewed" ||
    route.feeEvidence === "disclosed-unquantified";
}

function routeCause(route: V9ExitEvaluationRoute, factorKey?: keyof NonNullable<V9ExitRouteFactV2["factorStatuses"]>) {
  const status = factorKey === "access"
    ? route.factorStatuses?.access ?? (route.holderEligibility === "unknown" ? route.factorStatuses?.holderEligibility : undefined)
    : factorKey ? route.factorStatuses?.[factorKey] : route.status;
  const implicitUnknown = (factorKey === "holderEligibility" || factorKey === "access") && route.holderEligibility === "unknown" ||
    factorKey === "settlement" && route.settlementBoundUnproven ||
    factorKey === "observationConfidence" && route.observationConfidence === "unknown" ||
    factorKey === "executionConfidence" && route.modelConfidence === "unknown" ||
    factorKey === "capacityEvidenceTier" && (route.capacityEvidenceTier === undefined || route.capacityEvidenceTier === "unknown") ||
    factorKey === "cost" && hasUnquantifiedFee(route);
  return status === undefined && implicitUnknown
    ? { cause: "U" as const, causes: ["U" as const], causeGapIds: [] as string[], excluded: false }
    : resolveV9StatusCauses([status], route.gaps);
}

function feePreventsBonus(route: V9ExitEvaluationRoute): boolean {
  return hasUnquantifiedFee(route) && !routeCause(route, "cost").excluded;
}

/**
 * Match a route's output asset keys against required serial parents, including
 * `asset:<id>` prefixes and transitive serial wrapper descendants from
 * `dependencyPlan.serialPaths`.
 */
export function resolveV9ExitMatchedSerialParentIds(
  outputAssetKeys: readonly string[] | undefined,
  serialParentExitCeilings: ReadonlyMap<string, number> | undefined,
  wrapperParentByAssetId?: ReadonlyMap<string, readonly string[]>,
): string[] {
  if (!outputAssetKeys?.length || !serialParentExitCeilings || serialParentExitCeilings.size === 0) {
    return [];
  }
  const matched = new Set<string>();
  for (const rawKey of outputAssetKeys) {
    if (serialParentExitCeilings.has(rawKey)) matched.add(rawKey);
    const directId = rawKey.startsWith("asset:") ? rawKey.slice(6) : rawKey;
    if (serialParentExitCeilings.has(directId)) matched.add(directId);
    if (!wrapperParentByAssetId || wrapperParentByAssetId.size === 0) continue;
    const visited = new Set<string>([directId]);
    const queue: string[] = [directId];
    for (let index = 0; index < queue.length; index++) {
      const current = queue[index]!;
      for (const parentId of wrapperParentByAssetId.get(current) ?? []) {
        if (serialParentExitCeilings.has(parentId)) matched.add(parentId);
        if (!visited.has(parentId)) {
          visited.add(parentId);
          queue.push(parentId);
        }
      }
    }
  }
  return uniqueSorted([...matched]);
}

function evaluateRoute(
  route: V9ExitEvaluationRoute,
  request: V9ExitStressRequest,
  envelope: V9ValidatedPolicyEnvelope,
  routeParentCeiling?: number,
): { trace: V9ExitRouteTrace; preParentCeilingScore: number | null } {
  const routeAttributionCause = route.applicability === "not-applicable"
    ? { cause: null, causeGapIds: [] as readonly string[], excluded: false }
    : routeCause(route);
  const attribution = {
    routeId: route.routeId,
    lane: route.lane,
    routeFamily: route.routeFamily,
    cause: routeAttributionCause.cause,
    causeGapIds: routeAttributionCause.causeGapIds,
    scoringDisposition: route.applicability === "not-applicable"
      ? ("not-applicable" as const)
      : v9ScoringDisposition(routeAttributionCause.cause),
    effectiveScoringWeight: route.applicability === "not-applicable" || routeAttributionCause.excluded ? 0 : 1,
    confidenceDimensions: null,
    capacityEvidenceTier: route.capacityEvidenceTier ?? "unknown",
    rawSameNotionalCostBps: null,
    supportedComponentCeiling: null,
    ...(route.feeEvidence ? { feeEvidence: route.feeEvidence } : {}),
    observationConfidence: route.observationConfidence,
    modelConfidence: route.modelConfidence,
    observationHistory: route.observationHistory ?? null,
    ...(route.routeSuspension ? { routeSuspension: route.routeSuspension } : {}),
    ...(route.physicalToUsd ? { physicalToUsd: route.physicalToUsd } : {}),
    ...(route.executionCertificate ? { executionCertificate: route.executionCertificate } : {}),
    capacityScoringHorizon: route.capacityScoringHorizon,
    settlementDelaySec: route.settlementDelaySec,
    queueDepthUsd: route.queueDepthUsd,
    dailyLimitUsd: route.dailyLimitUsd,
    minRedeemUsd: route.minRedeemUsd,
  } as const;
  const excluded = (exclusionReason: V9ReasonCode | null): { trace: V9ExitRouteTrace; preParentCeilingScore: number | null } => ({
    trace: {
      routeKey: route.routeKey,
      ...attribution,
      score: null,
      included: false,
      exclusionReason,
      capacityPoint: null,
      components: null,
      confidenceFactor: null,
      capsApplied: [],
    },
    preParentCeilingScore: null,
  });
  const resolvedCapacity = resolveIncludedRouteCapacity(route, request, envelope);
  if (resolvedCapacity.state === "excluded") {
    return excluded(resolvedCapacity.exclusionReason);
  }
  if (resolvedCapacity.state !== "included") {
    return excluded(
      resolvedCapacity.state === "incomparable" ? "incomparable-route-requests" : "unsupported-same-notional-route",
    );
  }
  const { capacityPoint, valuedExecutableUsd, costEvidence } = resolvedCapacity;
  const testedInput = testedExitInput(route, resolvedCapacity.sourcePoint);
  const policy = envelope.policy.semantic.exit;
  const completionRatio = valuedExecutableUsd / request.requestedNotionalUsd;
  // Asset-relative materiality must not erase thin measured depth when the
  // absolute stress floor grows; coverage still uses the full stress request.
  if (!isExhaustionMeasurement(route) && !hasMaterialExitCapacity({
    executableCapacityUsd: capacityPoint.executableUsd,
    requestedNotionalUsd: request.rawSupplyRequestUsd,
  }, policy)) {
    return excluded("missing-same-notional-route");
  }
  const coverageScore = interpolateExitBreakpointScore(completionRatio, policy.coverageRatioBreakpoints);
  const absoluteScore = interpolateExitBreakpointScore(valuedExecutableUsd, policy.absoluteCapacityBreakpoints);
  const settlementCause = routeCause(route, "settlement");
  const unknownSettlement = route.settlementBoundUnproven ||
    settlementCause.cause === "C" || settlementCause.cause === "U";
  const delayMultiplier = unknownSettlement ? 1
    : settlementDelayMultiplier(route.settlementDelaySec, policy.settlementDelayBands);
  let capacity = blendExitCapacityComponent(coverageScore, absoluteScore) * delayMultiplier;
  const constraintMultipliers: string[] = [];
  if (route.queueDepthUsd !== null && route.queueDepthUsd > 0) {
    const serviceCapacityUsd = queueServiceCapacityUsd(route, capacityPoint);
    if (serviceCapacityUsd > 0) {
      const backlogRatio = route.queueDepthUsd / serviceCapacityUsd;
      const multiplier = descendingThresholdMultiplier(backlogRatio, policy.queueBacklogBands);
      capacity *= multiplier;
      if (multiplier < 1) constraintMultipliers.push(`queue-backlog:${multiplier}`);
    }
  }
  if (route.minRedeemUsd !== null) {
    const multiplier = descendingThresholdMultiplier(route.minRedeemUsd, policy.minimumRedeemBands);
    capacity *= multiplier;
    if (multiplier < 1) constraintMultipliers.push(`minimum-redeem:${multiplier}`);
  }
  const components = {
    access: route.holderEligibility === "unknown"
      ? unknownQuality("exit", routeCause(route, "holderEligibility").cause, envelope.policy.semantic)
      : policy.accessScores[route.access],
    settlement: unknownSettlement
      ? unknownQuality("exit", settlementCause.cause, envelope.policy.semantic)
      : policy.settlementScores[route.settlement],
    executionCertainty: policy.executionScores[route.execution],
    capacity,
    outputAssetQuality: Math.min(
      route.physicalToUsd ? policy.outputAssetScores["physical-commodity-delivery"] : policy.outputAssetScores[route.outputQuality],
      route.unboundedDeliveryCap === undefined ? 100 : policy.unboundedDeliveryCap,
    ) * route.outputValueRetention,
    cost:
      costEvidence === "upper-bound"
        ? unknownQuality("exit", routeCause(route, "cost").cause, envelope.policy.semantic)
        : clampScore(100 * (1 - capacityPoint.executionCostBps / Math.max(1, request.maxCostBps))),
  };
  const factorKeys = {
    access: "access", settlement: "settlement", executionCertainty: "executionConfidence",
    capacity: "capacity", outputAssetQuality: "output", cost: "cost",
  } as const;
  const scoredComponents = { ...components } as NonNullable<V9ExitRouteTrace["components"]>;
  const factorContributions: Record<string, V9CauseContribution> = {};
  let weightedScore = 0;
  let totalWeight = 0;
  for (const key of Object.keys(factorKeys) as (keyof typeof factorKeys)[]) {
    const causal = routeCause(route, factorKeys[key]);
    // Capacity and output remain measured even when adjacent research carries
    // a gap. Substitute only the genuinely unknown quality subfactor.
    const unknown = key !== "capacity" && key !== "outputAssetQuality" &&
      (causal.cause === "C" || causal.cause === "U");
    const value = causal.excluded ? null : unknown
      ? unknownQuality("exit", causal.cause, envelope.policy.semantic) : components[key];
    scoredComponents[key] = value;
    const weight = value === null ? 0 : policy.componentWeights[key];
    weightedScore += (value ?? 0) * weight;
    totalWeight += weight;
    factorContributions[key] = {
      score: value, cause: causal.cause, causeGapIds: causal.causeGapIds,
      scoringDisposition: v9ScoringDisposition(causal.cause), effectiveScoringWeight: weight,
    };
  }
  if (totalWeight > 0) {
    for (const contribution of Object.values(factorContributions)) contribution.effectiveScoringWeight /= totalWeight;
  }
  let score = totalWeight > 0 ? weightedScore / totalWeight : 0;
  const capsApplied: string[] = [...constraintMultipliers];
  // Retain the shipped materiality calibration: exhaustive submaterial
  // measurements remain visible at zero; non-exhaustive bounds were excluded.
  if (valuedExecutableUsd === 0) {
    score = 0;
    capsApplied.push("zero-executable-capacity");
  } else if (!hasMaterialExitCapacity({
    executableCapacityUsd: capacityPoint.executableUsd,
    requestedNotionalUsd: request.rawSupplyRequestUsd,
  }, policy)) {
    score = 0;
    capsApplied.push("immaterial-executable-capacity");
  } else {
    const firstPositiveCoverage = firstPositiveExitBreakpointValue(policy.coverageRatioBreakpoints);
    if (firstPositiveCoverage > 0 && completionRatio < firstPositiveCoverage && score > 50) {
      score = 50;
      capsApplied.push("insufficient-completion:50");
    }
  }
  const confidenceDimension = (key: "observationConfidence" | "executionConfidence" | "capacityEvidenceTier", value: number) => {
    const causal = routeCause(route, key);
    return { factor: causal.excluded ? 1 : value, cause: causal.cause, causeGapIds: causal.causeGapIds };
  };
  // Credit a certificate for the share of the *current* stress ask its point
  // measured, interpolating between the two declared rows. A capture-time
  // `exact-complete` label is not a claim about today's request: supply drift
  // can move the ask above the measured point. A `low`/`unknown` observation
  // label is never lifted; it keeps its table value (R2, fail closed).
  const certificatePoint = route.executionModelId && route.executionCertificate
    ? resolveExitExecutionBoundPoint(route.executionCertificate, request)
    : null;
  const certificateConfidence = certificatePoint !== null &&
    (certificatePoint.certification === "exact-complete" || certificatePoint.certification === "exact-lower-bound")
    ? (() => {
        const lower = policy.certificateConfidenceByCertification["exact-lower-bound"];
        const complete = policy.certificateConfidenceByCertification["exact-complete"];
        const covered = certificatePoint.certification === "exact-complete"
          ? Math.min(1, certificatePoint.requestedNotionalUsd / request.requestedNotionalUsd)
          : 0;
        return {
          observationFactor: lower.observationFactor + covered * (complete.observationFactor - lower.observationFactor),
          modelFactor: lower.modelFactor + covered * (complete.modelFactor - lower.modelFactor),
        };
      })()
    : null;
  // The same reviewed vault can also quote a modeled redemption. It has
  // no receipt for the current ask, even when the live quote is high confidence.
  const modeledVault = route.lane === "redemption" && !route.executionModelId &&
    route.physicalResourceKeys.some((key) => key.startsWith("execution-endpoint:"));
  const confidenceDimensions: V9ConfidenceDimensions = {
    observation: confidenceDimension("observationConfidence", Math.min(
      certificateConfidence !== null && route.observationConfidence === "medium"
        ? certificateConfidence.observationFactor
        : policy.observationConfidenceFactors[route.observationConfidence],
      staleObservationFactor(route, envelope))),
    model: confidenceDimension("executionConfidence", Math.min(
      modeledVault ? policy.certificateConfidenceByCertification["exact-lower-bound"].modelFactor : 1,
      certificateConfidence !== null && route.modelConfidence === "medium"
        ? certificateConfidence.modelFactor
        : route.evidenceKind === "documented-terms" && route.modelConfidence === "medium"
          ? policy.observationConfidenceFactors.medium
          : policy.modeledConfidenceFactors[route.modelConfidence === "unknown" ? "low" : route.modelConfidence])),
    capacityMethod: confidenceDimension("capacityEvidenceTier",
      route.capacityEvidenceTier === "live-queue-proxy" || route.capacityEvidenceTier === undefined ||
        route.capacityEvidenceTier === "unknown" ? policy.limitedCapacityConfidenceFactor : 1),
  };
  const confidenceFactor = Math.min(
    confidenceDimensions.observation.factor, confidenceDimensions.model.factor, confidenceDimensions.capacityMethod.factor,
  );
  if (route.observationState === "stale") capsApplied.push("observation:stale");
  score *= confidenceFactor;
  if (hasBoundedTerms(route) && score > policy.boundedTermsRecoveryCeiling) {
    score = policy.boundedTermsRecoveryCeiling;
    capsApplied.push("bounded-terms");
  }
  const preParentCeilingScore = clampScore(score);
  let finalRouteScore = preParentCeilingScore;
  if (routeParentCeiling !== undefined && routeParentCeiling < preParentCeilingScore - SCORE_EPSILON) {
    finalRouteScore = clampScore(routeParentCeiling);
    capsApplied.push("parent-exit-ceiling");
  }
  return {
    trace: {
      routeKey: route.routeKey,
      ...attribution,
      score: finalRouteScore,
      included: true,
      exclusionReason: null,
      confidenceDimensions,
      ...(testedInput ? { testedInput } : {}),
      costEvidence,
      rawSameNotionalCostBps: routeCause(route, "cost").cause === null && !hasUnquantifiedFee(route) ? capacityPoint.executionCostBps : null,
      supportedComponentCeiling: totalWeight > 0 ? weightedScore / totalWeight : null,
      factorContributions,
      capacityPoint: {
        ...capacityPoint,
        executableUsd: roundTo(valuedExecutableUsd, 2),
        completionRatio: roundTo(completionRatio, 2),
        executionCostBps: capacityPoint.executionCostBps,
      },
      components: {
        ...scoredComponents,
        capacity: scoredComponents.capacity === null ? null : roundTo(scoredComponents.capacity, 2),
        outputAssetQuality: scoredComponents.outputAssetQuality === null ? null : roundTo(scoredComponents.outputAssetQuality, 2),
        cost: scoredComponents.cost === null ? null : roundTo(scoredComponents.cost, 2),
      },
      confidenceFactor,
      capsApplied: uniqueSorted(capsApplied),
    },
    preParentCeilingScore,
  };
}

function mapHolderAccess(route: V9ExitRouteFactV2): {
  access: V9ExitAccess;
  holderEligibility: V9ExitHolderEligibility;
} {
  switch (route.holderAccess) {
    case "permissionless":
      return { access: "permissionless-onchain", holderEligibility: "any-holder" };
    case "retail-open":
      return { access: "issuer-api", holderEligibility: "any-holder" };
    case "institutional-eligible":
      return { access: "issuer-api", holderEligibility: "verified-customer" };
    case "verified-customer-neutral":
      return { access: "issuer-api", holderEligibility: "verified-customer-neutral" };
    case "allowlisted":
      return { access: "whitelisted-onchain", holderEligibility: "whitelisted-primary" };
    case "issuer-only":
      return { access: "manual", holderEligibility: "issuer-discretionary" };
    case "unknown":
      return { access: "manual", holderEligibility: "unknown" };
  }
}

function mapExecution(route: V9ExitRouteFactV2): V9ExitExecution {
  if (route.output.valuation?.basis === "nav") return "rules-based-nav";
  if (route.output.kind === "basket" && route.executionModel !== "discretionary") return "deterministic-basket";
  if (
    route.executionModel === "atomic" ||
    route.executionModel === "deterministic" ||
    route.executionModel === "market-depth"
  ) {
    return "deterministic-onchain";
  }
  return "opaque";
}

function mapSettlement(route: V9ExitRouteFactV2): V9ExitSettlement {
  switch (route.settlementModel) {
    case "atomic":
      return "atomic";
    case "same-day":
      return "same-day";
    case "bounded-delay":
      return (route.settlementSlaSec ?? Number.POSITIVE_INFINITY) <= 3_600 ? "immediate" : "days";
    case "queued":
    case "eventual":
      return "queued";
    case "unknown":
      return "queued";
  }
}

function mapOutputQuality(route: V9ExitRouteFactV2): V9ExitOutputQuality {
  if (route.output.valuation?.basis === "nav") return "nav";
  if (route.output.kind === "physical-commodity-delivery") return "physical-commodity-delivery";
  if (route.output.kind === "fiat") return "stable-single";
  if (route.output.kind === "tracked-stablecoin") {
    return route.output.assetKeys.length === 1 ? "stable-single" : "stable-basket";
  }
  if (route.output.kind === "basket") return "mixed-collateral";
  return "mixed-collateral";
}

function statusApplicability(route: V9ExitRouteFactV2): V9ExitEvaluationRoute["applicability"] {
  if (
    route.output.kind === "physical-commodity-delivery" &&
    route.output.sameNotionalEligible === false &&
    route.factorStatuses?.capacity?.applicability.state === "not-applicable" &&
    route.factorStatuses.capacity.applicability.policyRuleId === PHYSICAL_DELIVERY_CAPACITY_POLICY_RULE_ID
  ) {
    return "not-applicable";
  }
  return route.status.applicability.state;
}

/** Maps policy-independent normalized facts into the explicit candidate Exit component vocabulary. */
export function projectV9ExitEvaluationRoute(route: V9ExitRouteFactV2): V9ExitEvaluationRoute {
  const access = mapHolderAccess(route);
  return {
    routeKey: route.routeKey,
    routeId: route.routeId,
    status: route.status,
    factorStatuses: route.factorStatuses,
    capacityEvidenceTier: route.capacityEvidenceTier ?? "unknown",
    lane: route.lane,
    routeFamily: route.routeFamily,
    applicability: statusApplicability(route),
    settlementBoundUnproven: route.settlementBoundUnproven ?? false,
    observationState: route.status.observationState,
    scoreEligible: route.scoreEligible,
    coverageClass: route.coverageClass,
    evidenceKind: route.evidenceKind,
    feeEvidence: route.feeEvidence ?? null,
    observationConfidence: route.observationConfidence,
    modelConfidence: route.modelConfidence,
    observationHistory: route.observationHistory ?? null,
    ...(route.routeSuspension ? { routeSuspension: route.routeSuspension } : {}),
    ...(route.physicalToUsd ? { physicalToUsd: route.physicalToUsd } : {}),
    ...(route.executionModelId ? { executionModelId: route.executionModelId } : {}),
    ...(route.executionCertificate ? { executionCertificate: route.executionCertificate } : {}),
    ...access,
    capacityScoringHorizon: route.capacityScoringHorizon ?? "unknown",
    settlement: mapSettlement(route),
    // A reviewed settlement SLA is the delay the settlement-delay multiplier
    // prices. When the review layer publishes no explicit SLA (the `days` and
    // `queued` models carry a null SLA), fall back to the route's reviewed
    // settlement horizon so a slower non-atomic redemption is discounted by its
    // real settlement speed rather than treated as instantaneous. Atomic and
    // DEX routes carry an explicit `0` SLA (not null), so this fallback never
    // fires for them and their multiplier stays 1.0.
    settlementDelaySec: route.settlementSlaSec ?? route.request?.settlementHorizonSec ?? 0,
    queueDepthUsd: route.queueDepthUsd ?? null,
    dailyLimitUsd: route.dailyLimitUsd ?? null,
    minRedeemUsd: route.minRedeemUsd ?? null,
    execution: mapExecution(route),
    outputQuality: mapOutputQuality(route),
    outputAssetKeys: route.output.assetKeys,
    ...(route.retainsInputExposure ? { retainsInputExposure: true } : {}),
    outputResolved: isV9ExitRouteOutputResolved(route.output),
    outputValueRetention: Math.min(1, route.output.valuation?.valueRetentionRatio ?? 0),
    ...(route.output.unboundedDeliveryCap !== undefined ? { unboundedDeliveryCap: route.output.unboundedDeliveryCap } : {}),
    capacityCurve: route.capacityCurve.every((point) => point.executionCostBps !== null)
      ? route.capacityCurve as readonly V9ExitCapacityPoint[]
      : route.capacityCurve.filter((point): point is V9ExitCapacityPoint => point.executionCostBps !== null),
    failureDomains: route.failureDomains.map((domain) => `${domain.kind}:${domain.key}`),
    physicalResourceKeys: route.physicalResourceKeys,
  };
}

/**
 * A bridge-materiality-only bound leaves the current circulating USD amount
 * established by the supply producer. Use it only to size Exit; do not promote
 * the supply status or infer a chain/bridge partition for any other consumer.
 */
export function selectV9ExitCirculatingUsd(supply: V9AssetFactsBase["supply"]): number | null {
  const { status } = supply;
  const currentAmountWithUnknownDistribution =
    status.observationState === "bounded-unknown" &&
    status.applicability.state === "required" &&
    status.applicability.policyRuleId === "v9.supply.bridge-materiality";
  return status.observationState === "known" || currentAmountWithUnknownDistribution
    ? supply.circulatingUsd
    : null;
}

/** Retain the original amount evidence clock even when it cannot size the request. */
function resolveV9ExitSupplySizing(
  asset: Pick<V9AssetFactsBase, "supply"> & Partial<Pick<V9AssetFactsBase, "evidence">>,
): {
  circulatingUsd: number | null;
  supplyObservedAtSec: number | null;
  sizingUncertaintyReason: V9ExitStressRequest["sizingUncertaintyReason"];
} {
  const circulatingUsd = selectV9ExitCirculatingUsd(asset.supply);
  const supplyEvidence = asset.evidence?.filter((reference) =>
    asset.supply.status.evidenceRefIds.includes(reference.evidenceId));
  const supplyObservedAtSec = supplyEvidence?.length
    ? Math.min(...supplyEvidence.map((reference) => reference.observedAtSec)) : null;
  return {
    circulatingUsd,
    supplyObservedAtSec,
    sizingUncertaintyReason: circulatingUsd !== null && Number.isFinite(circulatingUsd) && circulatingUsd > 0
      ? null : asset.supply.status.observationState === "stale" ? "stale-supply"
        : asset.supply.circulatingUsd === null ? "missing-supply" : "unusable-supply",
  };
}

export function projectV9ExitAssetFacts(
  asset: Pick<V9AssetFactsBase, "supply" | "exitStatus" | "exitRoutes"> &
    Partial<Pick<V9AssetFactsBase, "evidence" | "exitCoverage" | "priorVerifiedEmptyExitCeiling">> & {
      gaps?: readonly V9FactGapV3[];
    },
) {
  return {
    ...resolveV9ExitSupplySizing(asset),
    gaps: asset.gaps,
    portfolioFactStatus: asset.exitStatus,
    verifiedNoPoolsSupplyShare: asset.exitCoverage?.verifiedNoPoolsSupplyShare,
    ...(asset.priorVerifiedEmptyExitCeiling === undefined
      ? {}
      : { priorVerifiedEmptyExitCeiling: asset.priorVerifiedEmptyExitCeiling }),
    portfolioStatus:
      asset.exitStatus.observationState === "known" && asset.exitStatus.applicability.state === "required"
        ? "reviewed-complete" as const
        : "incomplete" as const,
    routes: asset.exitRoutes.map(projectV9ExitEvaluationRoute),
  };
}

/** Absence of an execution chain is not evidence of a separate failure domain. */
function hasExitRailIdentity(route: V9ExitEvaluationRoute): boolean {
  if (!route.physicalResourceKeys.length || !route.failureDomains.length) return false;
  if (route.routeFamily === "issuer-redemption" || route.routeFamily === "dex-orderbook" ||
      (route.routeFamily === "eventual-redemption" && route.physicalResourceKeys.some(key => key.startsWith("issuer:")))) return true;
  return route.failureDomains.some(key => key.startsWith("chain:") && resolveChainId(key.slice(6)) !== null);
}

function disjoint(left: readonly string[], right: readonly string[]): boolean {
  let l = 0;
  let r = 0;
  while (l < left.length && r < right.length) {
    const order = compareText(left[l]!, right[r]!);
    if (order === 0) return false;
    if (order < 0) l++;
    else r++;
  }
  return true;
}

export function evaluateV9Exit(
  args: {
    circulatingUsd: number | null;
    supplyObservedAtSec?: number | null;
    sizingUncertaintyReason?: V9ExitStressRequest["sizingUncertaintyReason"];
    assetId?: string;
    clockSec?: number;
    portfolioStatus?: "reviewed-complete" | "incomplete";
    portfolioFactStatus?: V9FactStatusV2;
    verifiedNoPoolsSupplyShare?: number;
    priorVerifiedEmptyExitCeiling?: V9AssetFactsBase["priorVerifiedEmptyExitCeiling"];
    serialParentExitCeilings?: ReadonlyMap<string, number>;
    wrapperParentByAssetId?: ReadonlyMap<string, readonly string[]>;
    gaps?: readonly V9FactGapV3[];
    routes: readonly V9ExitEvaluationRoute[];
  },
  envelope: V9ValidatedPolicyEnvelope,
): V9ExitEvaluationResult {
  assertV9ValidatedPolicyEnvelope(envelope);
  const sizingUnknown = args.circulatingUsd === null || !Number.isFinite(args.circulatingUsd) || args.circulatingUsd <= 0;
  const inventoryCause = resolveV9StatusCauses([args.portfolioFactStatus], args.gaps);
  const pillarMetadata = {
    aggregationDisposition: "included" as "included" | "excluded-a-b",
    causeGapIds: inventoryCause.causeGapIds,
    limitedEvidenceCauses: inventoryCause.causes.filter((cause): cause is "A" | "C" | "U" => cause === "A" || cause === "C" || cause === "U"),
    supportedComponentKeys: [] as string[],
  };
  const stressRequest: V9ExitStressRequest = {
    ...selectV9ExitStressRequest(args.circulatingUsd, envelope),
    supplyObservedAtSec: args.supplyObservedAtSec ?? null,
    sizingUncertaintyReason: sizingUnknown
      ? args.sizingUncertaintyReason ?? (args.circulatingUsd === null ? "missing-supply" : "unusable-supply")
      : null,
  };
  const routes = args.routes.map((route) => {
    route = { ...route, gaps: args.gaps ?? route.gaps };
    if (!route.executionModelId) return route;
    const certificate = route.executionCertificate;
    const measuredRequest = certificate ? resolveExitExecutionBoundPoint(certificate, stressRequest) : null;
    const admission = certificate && measuredRequest && args.assetId !== undefined && args.clockSec !== undefined
      ? admitExitExecutionCertificate({
          certificate, envelope, assetId: args.assetId, clockSec: args.clockSec,
          inputGenerationId: exitExecutionInputGenerationId(args.assetId, measuredRequest, certificate.inputReference),
          observationGenerationId: domainDigest("safety-score-v10.exit-execution-source.v1", certificate.source),
          request: measuredRequest,
        })
      : null;
    return admission && admission.state !== "unavailable"
      ? { ...route, coverageClass: admission.point.requestedNotionalUsd === stressRequest.requestedNotionalUsd
          ? admission.point.certification : "exact-lower-bound" as const }
      : { ...route, scoreEligible: false };
  }).sort((left, right) => compareText(left.routeKey, right.routeKey));
  const superseded = supersededModeledRoutes(routes, stressRequest, envelope);
  const matchedParentIdsByRoute = routes.map((route) =>
    resolveV9ExitMatchedSerialParentIds(
      route.outputAssetKeys,
      args.serialParentExitCeilings,
      args.wrapperParentByAssetId,
    ),
  );
  const routeEvaluations = routes.map((route, index) => {
    const matchedParentIds = matchedParentIdsByRoute[index]!;
    const routeParentCeiling =
      matchedParentIds.length > 0 && args.serialParentExitCeilings !== undefined
        ? Math.min(...matchedParentIds.map((id) => args.serialParentExitCeilings!.get(id)!))
        : undefined;
    const evaluatedRoute = evaluateRoute(route, stressRequest, envelope, routeParentCeiling);
    return !superseded.has(route.routeKey)
      ? evaluatedRoute
      : {
          trace: {
            ...evaluatedRoute.trace,
            included: false,
            score: null,
            effectiveScoringWeight: 0,
            supportedComponentCeiling: null,
            exclusionReason: null,
          },
          preParentCeilingScore: null,
        };
  });
  const traces = routeEvaluations.map((entry) => entry.trace);
  const negligible = new Map<string, V9ExitRouteTrace>();
  for (const [index, route] of routes.entries()) {
    if (route.lane !== "dex") continue;
    // Read raw capacity, before valuation/rounding; zero lower bounds are diagnostic only.
    const capacity = resolveIncludedRouteCapacity(route, stressRequest, envelope, true);
    if (capacity.state !== "included" || hasMaterialExitCapacity({
      executableCapacityUsd: capacity.capacityPoint.executableUsd,
      requestedNotionalUsd: stressRequest.rawSupplyRequestUsd,
    }, envelope.policy.semantic.exit)) continue;
    const trace = traces[index]!;
    const testedInput = testedExitInput(route, capacity.sourcePoint);
    negligible.set(route.routeKey, { ...trace, ...(testedInput ? { testedInput } : {}), included: false, effectiveScoringWeight: 0,
      capacityPoint: trace.capacityPoint ?? { ...capacity.capacityPoint,
        executableUsd: roundTo(capacity.valuedExecutableUsd, 2),
        completionRatio: roundTo(capacity.valuedExecutableUsd / stressRequest.requestedNotionalUsd, 2),
      }, exclusionReason: "missing-same-notional-route",
      capsApplied: uniqueSorted([...trace.capsApplied, "immaterial-executable-capacity"]),
    });
  }
  const completeNonViableSuspensionPortfolio = args.portfolioStatus === "reviewed-complete" &&
    inventoryCause.causes.every((cause) => cause === "D") &&
    routes.some((route) => route.applicability === "required" && route.routeSuspension !== undefined) &&
    routes.every((route, index) => {
      if (route.applicability === "not-applicable" || superseded.has(route.routeKey)) return true;
      const causes = resolveV9StatusCauses([route.status, route.factorStatuses?.capacity, route.factorStatuses?.output], route.gaps);
      if (route.applicability !== "required" || causes.causes.some((cause) => cause !== "D")) return false;
      const trace = traces[index]!;
      return route.routeSuspension !== undefined && trace.cause === "D" ||
        isExhaustionMeasurement(route) && trace.included && trace.score === 0 &&
          trace.capsApplied.some((cap) => cap === "zero-executable-capacity" || cap === "immaterial-executable-capacity");
    });
  if (negligible.size > 0 && !completeNonViableSuspensionPortfolio) {
    // Preserve unknown pricing, but never erase an exhaustive census beside known closed channels.
    const withoutDust = evaluateV9Exit({ ...args, routes: args.routes.filter((route) => !negligible.has(route.routeKey)) }, envelope);
    const retained = new Map(withoutDust.routes.map((route) => [route.routeKey, route]));
    return { ...withoutDust, routes: routes.map((route) => negligible.get(route.routeKey) ?? retained.get(route.routeKey)!) };
  }
  let evaluated = traces
    .flatMap((trace, index) =>
      trace.score === null
        ? []
        : [{
            trace,
            route: routes[index]!,
            score: trace.score,
            preParentCeilingScore: routeEvaluations[index]!.preParentCeilingScore ?? trace.score,
            parentExitIds: matchedParentIdsByRoute[index]!,
          }],
    )
    .sort((left, right) =>
      right.score - left.score ||
      right.preParentCeilingScore - left.preParentCeilingScore ||
      compareText(left.route.routeKey, right.route.routeKey),
    );
  const diagnosticReasons = traces.flatMap((trace) => (trace.exclusionReason ? [trace.exclusionReason] : []));
  pillarMetadata.causeGapIds = uniqueSorted([...pillarMetadata.causeGapIds, ...traces.flatMap((trace) => trace.causeGapIds),
    ...routes.filter((route) => route.applicability !== "not-applicable").flatMap((route) => Object.keys(route.factorStatuses ?? {}).flatMap((key) =>
      routeCause(route, key as keyof NonNullable<V9ExitRouteFactV2["factorStatuses"]>).causeGapIds))]);
  pillarMetadata.supportedComponentKeys = evaluated.map((candidate) => candidate.route.routeKey).sort(compareText);
  pillarMetadata.limitedEvidenceCauses = [];
  const excludedCause = (trace: V9ExitRouteTrace) => {
    const route = routes.find((route) => route.routeKey === trace.routeKey)!;
    if (route.applicability === "not-applicable") {
      return { cause: null, causes: [] as V9EvidenceCause[], causeGapIds: [] as string[], excluded: false };
    }
    return trace.exclusionReason === "unproven-settlement-bound" ? routeCause(route, "settlement")
      : trace.exclusionReason === "unresolved-exit-output" ? routeCause(route, "output")
        : routeCause(route, "capacity").cause !== null ? routeCause(route, "capacity") : routeCause(route);
  };
  const excludedGap = (trace: V9ExitRouteTrace) => excludedCause(trace).excluded;
  // A submaterial redemption measurement cannot establish exhaustion beside an unmeasured rail.
  if (evaluated.length > 0 &&
    evaluated.every((candidate) => candidate.trace.capsApplied.includes("immaterial-executable-capacity")) &&
    (inventoryCause.cause === "A" || inventoryCause.cause === "C" || inventoryCause.cause === "U" ||
      traces.some((trace, index) => {
        if (trace.included || trace.exclusionReason === null ||
          routes[index]!.applicability === "not-applicable" || routes[index]!.routeSuspension) return false;
        const causal = excludedCause(trace);
        return causal.cause !== "D" && (!causal.excluded || causal.cause === "A");
      }))) {
    // Both publication paths use inclusion to distinguish recovery from a diagnostic measurement.
    for (const { trace } of evaluated) {
      trace.included = false;
      trace.effectiveScoringWeight = 0;
      trace.exclusionReason = "missing-same-notional-route";
    }
    evaluated = [];
    pillarMetadata.supportedComponentKeys = [];
  }
  if (evaluated.length === 0) {
    const hasBoundedMissingRoute = diagnosticReasons.includes("missing-same-notional-route") ||
      routes.some((route) => route.routeSuspension !== undefined ||
        (route.applicability !== "not-applicable" && !route.settlementBoundUnproven &&
          !isExhaustionMeasurement(route))) ||
      diagnosticReasons.some((reason) => reason !== "unproven-settlement-bound");
    const hasUnprovenSettlementBound = diagnosticReasons.includes("unproven-settlement-bound");
    const provenEmptyInventory = args.portfolioStatus === "reviewed-complete" && routes.length === 0 &&
      !inventoryCause.excluded && inventoryCause.cause !== "C" && inventoryCause.cause !== "U";
    // A reviewed census proving no routes exist is adverse. A non-empty
    // inventory whose routes were excluded or unmeasured is missing evidence,
    // not proof of exhaustion; admitted exhaustive zeros remain included.
    const defaultReason = provenEmptyInventory
      ? "no-viable-exit-path"
      : !hasBoundedMissingRoute && hasUnprovenSettlementBound
        ? "unproven-settlement-bound"
        : "missing-same-notional-route";
    const pureExcludedInventory = !provenEmptyInventory && (routes.length === 0 ? inventoryCause.excluded
      : (inventoryCause.cause === null || inventoryCause.excluded) && traces.every((trace) => excludedGap(trace)));
    pillarMetadata.limitedEvidenceCauses = provenEmptyInventory || pureExcludedInventory ? [] : uniqueSorted([
      ...inventoryCause.causes, ...traces.flatMap((trace) => excludedCause(trace).causes),
      ...routes.filter((route, index) => route.applicability !== "not-applicable" && !excludedGap(traces[index]!))
        .flatMap((route) => resolveV9StatusCauses(Object.values(route.factorStatuses ?? {}), route.gaps).causes),
      ...(inventoryCause.cause === null && traces.every((trace) => excludedCause(trace).cause === null) ? ["U"] : []),
    ]).filter((cause): cause is "A" | "C" | "U" => cause === "A" || cause === "C" || cause === "U");
    const baseUnavailableScore = roundTo(
      (1 - (args.verifiedNoPoolsSupplyShare ?? 0)) *
        unknownQuality(
          "exit",
          pillarMetadata.limitedEvidenceCauses.includes("C") ? "C" : inventoryCause.cause,
          envelope.policy.semantic,
        ),
      2,
    );
    const ceiling = provenEmptyInventory ? undefined : args.priorVerifiedEmptyExitCeiling;
    const ceilingExpired = ceiling?.expired === true;
    return {
      ...pillarMetadata,
      aggregationDisposition: pureExcludedInventory
        ? "excluded-a-b"
        : ceilingExpired
          ? "unavailable"
          : "included",
      score: provenEmptyInventory
        ? 0
        : pureExcludedInventory || ceilingExpired
          ? null
          : ceiling !== undefined
            ? Math.min(baseUnavailableScore, ceiling.scoreCeiling)
            : baseUnavailableScore,
      ...(ceiling === undefined ? {} : { priorVerifiedEmptyExitCeiling: ceiling }),
      stressRequest,
      primaryRouteKey: null,
      diversificationRouteKey: null,
      diversificationBonus: 0,
      reasons: uniqueSorted([
        defaultReason,
        ...diagnosticReasons,
      ]) as V9ReasonCode[],
      routes: traces,
    };
  }

  type Candidate = typeof evaluated[number] & {
    domains: string[];
    resources: string[];
    parentExitIds: string[];
    identified: boolean;
    bonusEligible: boolean;
  };
  const candidates: Candidate[] = evaluated.map((candidate) => ({
    ...candidate,
    domains: uniqueSorted(candidate.route.failureDomains),
    resources: uniqueSorted(candidate.route.physicalResourceKeys),
    parentExitIds: candidate.parentExitIds,
    identified: hasExitRailIdentity(candidate.route),
    bonusEligible: !feePreventsBonus(candidate.route),
  }));
  const routesIndependent = (left: Candidate, right: Candidate): boolean =>
    disjoint(left.domains, right.domains) &&
    disjoint(left.resources, right.resources) &&
    disjoint(left.parentExitIds, right.parentExitIds);
  if (candidates.length > envelope.policy.semantic.exit.maximumScoreEligiblePortfolioCandidates) {
    const overflow = args.gaps?.find((gap) => args.portfolioFactStatus?.gapIds.includes(gap.gapId) &&
      gap.causeProof.cause === "A" && gap.causeProof.producerState === "unsupported-reader" &&
      gap.causeProof.rejectionCode === "route-inventory-over-limit" && gap.causeScope?.pillar === "exit" &&
      gap.causeScope.componentKey === "exit-routes" && gap.causeScope.requiredDatum === "route-inventory");
    if (!overflow) throw new Error("route-inventory-over-limit requires the compiler's scoped reader rejection");
    return { ...pillarMetadata, aggregationDisposition: "excluded-a-b", supportedComponentKeys: [], limitedEvidenceCauses: [],
      score: null, stressRequest, primaryRouteKey: null, diversificationRouteKey: null, diversificationBonus: 0,
      reasons: ["missing-runtime-route-evidence"],
      routes: traces.map((trace) => ({ ...trace, score: null, included: false, capacityPoint: null, components: null,
        cause: "A", causeGapIds: uniqueSorted([...trace.causeGapIds, overflow.gapId]),
        scoringDisposition: "excluded-pipeline", effectiveScoringWeight: 0, supportedComponentCeiling: null,
        confidenceFactor: null, confidenceDimensions: null, exclusionReason: "unsupported-same-notional-route" })) };
  }
  let primary = candidates[0]!;
  let independent: Candidate | undefined;
  let diversificationBonus = 0;
  let bestScore = primary.score;
  const consider = (first: Candidate, second?: Candidate) => {
    const main = second && (
      second.score > first.score ||
      (second.score === first.score && (
        second.preParentCeilingScore > first.preParentCeilingScore ||
        (second.preParentCeilingScore === first.preParentCeilingScore &&
          compareText(second.route.routeKey, first.route.routeKey) < 0)
      ))
    ) ? second : first;
    const backup = second ? main === first ? second : first : undefined;
    const bonus = backup && main.bonusEligible && backup.bonusEligible
      ? Math.min(100 - main.score, 100 * envelope.policy.semantic.exit.independentRouteBenefitLimit) * backup.score / 100 : 0;
    const combined = main.score + bonus;
    if (combined > bestScore || (combined === bestScore && (
      main.score > primary.score || (main.score === primary.score && (
        main.preParentCeilingScore > primary.preParentCeilingScore || (main.preParentCeilingScore === primary.preParentCeilingScore && (
          (backup?.score ?? 0) > (independent?.score ?? 0) || ((backup?.score ?? 0) === (independent?.score ?? 0) && (
            compareText(main.route.routeKey, primary.route.routeKey) < 0 ||
            (main.route.routeKey === primary.route.routeKey && compareText(backup?.route.routeKey ?? "", independent?.route.routeKey ?? "") < 0)))))))))) {
      primary = main;
      independent = backup;
      diversificationBonus = bonus;
      bestScore = combined;
    }
  };
  for (let i = 0; i < candidates.length; i++) {
    const left = candidates[i]!;
    consider(left);
    for (let j = i + 1; j < candidates.length; j++) {
      const right = candidates[j]!;
      if (left.identified && right.identified && routesIndependent(left, right)) consider(left, right);
    }
  }
  const hasOtherIncludedRoute = evaluated.length > 1;
  const controllingCauses: ("C" | "U")[] = [];
  for (const candidate of independent && diversificationBonus > 0 ? [primary, independent] : [primary]) {
    const trace = candidate.trace;
    if (candidate.score <= 0) continue;
    for (const contribution of Object.values(trace.factorContributions ?? {})) {
      if (contribution.effectiveScoringWeight > 0 && contribution.score !== null && contribution.score < 100 &&
        (contribution.cause === "C" || contribution.cause === "U")) controllingCauses.push(contribution.cause);
    }
    for (const dimension of Object.values(trace.confidenceDimensions ?? {})) {
      if (dimension.factor < 1 && dimension.factor === trace.confidenceFactor &&
        (dimension.cause === "C" || dimension.cause === "U")) controllingCauses.push(dimension.cause);
    }
  }
  pillarMetadata.limitedEvidenceCauses = uniqueSorted(controllingCauses);
  return {
    ...pillarMetadata,
    score: roundTo(primary.score + diversificationBonus, 2),
    stressRequest,
    primaryRouteKey: primary.route.routeKey,
    diversificationRouteKey: independent?.route.routeKey ?? null,
    diversificationBonus: roundTo(diversificationBonus, 2),
    reasons: uniqueSorted([
      ...(sizingUnknown ? ["missing-same-notional-route"] : []),
      ...(primary.score === 0 && candidates.every((candidate) => candidate.preParentCeilingScore === 0)
        ? ["no-viable-exit-path"]
        : []),
      ...(hasOtherIncludedRoute && !candidates.some((candidate) => candidate !== primary && routesIndependent(primary, candidate)) ? ["correlated-exit-routes"] : []),
    ]) as V9ReasonCode[],
    routes: traces,
  };
}
