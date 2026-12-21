import type { BridgeRouteControl, BridgeRouteDeployment, BridgeRouteRiskProfile } from "@shared/types/stablecoin-meta-control-schemas";
import { DEX_ROUTE_CAPABILITY_MATRIX_VERSION } from "@shared/lib/p4-exit-route-capability-policy";
import type { RedemptionV9RouteReviewTerms } from "@shared/lib/redemption-backstop-configs/shared";
import { domainDigest } from "@shared/lib/safety-score-v9/primitives";
import type { V9MechanismQualityLevel } from "@shared/types/safety-score-v9-backing";
import type { V9EconomicControlReviewV2 } from "@shared/types/safety-score-v9-facts";
import type { ExitRouteCapacityPoint } from "@shared/types/exit-route";
import { createAssetBuildContext } from "../safety-score-v9/fact-set-context";
import { materializeSafetyScoreV9FactSetExtension, type SafetyScoreV9FactSetExtensionV2 } from "../safety-score-v9/fact-set";
import { buildSafetyScoreV9RetainedRedemptionRoutes, buildSafetyScoreV9RouteReviews } from "../safety-score-v9/extension-routes";
import { normalizeSafetyScoreV9CompilerInput, type SafetyScoreV9CompilerInput } from "../safety-score-v9/native-input";
import { makeV9Extension, makeV9FixedInput, v9Status } from "../../test-helpers/v9-fixed-input";
import { localControl } from "./safety-score-v9-fact-set.test-support";

/** Admit the ordinary fixed-input fixtures, then exercise builders without the compiler facade. */
export function factBuilderContext(
  fixed = makeV9FixedInput(),
  extension: SafetyScoreV9FactSetExtensionV2 = makeV9Extension({
    registryFingerprint: fixed.registryFingerprint,
    clockSec: fixed.clockSec,
  }),
) {
  const normalized = normalizeSafetyScoreV9CompilerInput(fixed);
  const admitted = materializeSafetyScoreV9FactSetExtension(normalized, extension);
  return createAssetBuildContext(normalized, admitted, admitted.assets[0]!,
    domainDigest("safety-score-v9.fact-builder-test-research.v1", admitted));
}

export function reviewSource(label: string, url: string) {
  return { label, url };
}

export function reviewPin(reviewedAt: string, sources: { label: string; url: string }[], reviewer = "Fixture reviewer") {
  return { reviewedAt, reviewer, sources };
}

export function supported(quality: V9MechanismQualityLevel) {
  return { disposition: "supported" as const, quality };
}

export function freshCapture(updatedAt: number) {
  return { updatedAt, ageSeconds: 0, stale: false };
}

export function exactCapacityPoint(requestedNotionalUsd: number, executionCostBps?: number): ExitRouteCapacityPoint {
  return {
    requestedNotionalUsd, maxCostBps: 200, executableUsd: requestedNotionalUsd, completionRatio: 1,
    ...(executionCostBps === undefined ? {} : { executionCostBps }),
  };
}

export function exitOutputValue(unitValueUsd: number, sourceId: string, observedAt: number) {
  return { outputUnitValueUsd: unitValueUsd, outputUnitValueSourceId: sourceId, outputUnitValueObservedAt: observedAt };
}

export function outputPrice(priceUsd: number, sourceId: string, observedAtSec: number) {
  return { priceUsd, sourceId, observedAtSec, confidence: "high" as const };
}

export function capturedRouteReviews(fixed: SafetyScoreV9CompilerInput, assetId: string) {
  return {
    routeReviews: buildSafetyScoreV9RouteReviews(fixed, assetId),
    retainedRoutes: buildSafetyScoreV9RetainedRedemptionRoutes(fixed, assetId),
  };
}

export function boundedRouteTerms(
  missingScoringFields: RedemptionV9RouteReviewTerms["missingScoringFields"],
  reviewedAt: string,
  rationale: string,
  docs?: RedemptionV9RouteReviewTerms["docs"],
): RedemptionV9RouteReviewTerms {
  return { scoringDisposition: "bounded-terms-gap", missingScoringFields, reviewedAt, rationale, ...(docs === undefined ? {} : { docs }) };
}

export function emptyDexCoverage() {
  return {
    status: "populated" as const, capabilityMatrixVersion: DEX_ROUTE_CAPABILITY_MATRIX_VERSION,
    retainedPoolCount: 0, observationCount: 0, scoreEligibleObservationCount: 0, unsupportedPoolCount: 0,
    evidenceCounts: {}, unsupportedReasons: {},
  };
}

export function reviewedUnboundedMint(assetId: string) {
  return { state: "reviewed-controls" as const, controls: [localControl({
    controlKey: "mint:known", deploymentKey: `asset:${assetId}`, controlKind: "mint",
    capabilities: ["mint"], capSemantics: { kind: "unbounded", bound: null },
    claimImpairment: "unbounded", economicLossScope: "global-claim", delaySec: null,
    keyCustody: "hsm", modulesOrGuards: "none-detected",
    failureDomains: [{ kind: "mint-control", key: "ethereum:0x4444444444444444444444444444444444444444" }],
  })] };
}

export function immutableMintReview(
  reconciliation: V9EconomicControlReviewV2["mint"]["reconciliation"],
  supervision: V9EconomicControlReviewV2["mint"]["supervision"],
) {
  return {
    controlKey: "mint:known", status: v9Status("known", "v9.control.mint-review"),
    reconciliation, supervision, upgrade: { state: "immutable" as const, controlKey: null },
  };
}

export function bridgeFixtures(reviewedAt: string, source: ReturnType<typeof reviewSource>, baseRoute: string) {
  function route(id: string, overrides: Partial<BridgeRouteDeployment> = {}): BridgeRouteDeployment {
    const separator = id.indexOf(":");
    const chain = id.slice(0, separator);
    return {
      id,
      destinationChain: chain,
      contractAddress: id.slice(separator + 1),
      protocol: "Fixture transfer rail",
      issuanceModel: "native-issuance",
      routeClass: "native",
      riskTier: "single-chain-or-native",
      semantics: "native-mint",
      scope: "canonical",
      reviewDisposition: "reviewed",
      observedAt: reviewedAt,
      sources: [source],
      ...overrides,
    };
  }

  function bridgeControl(overrides: Partial<BridgeRouteControl> = {}): BridgeRouteControl {
    return {
      id: "fixture-bridge-control",
      label: "Fixture structured bridge controller",
      routeRefs: [baseRoute],
      capabilities: ["bridge-mint"],
      controllerChain: "base",
      controllerAddress: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      authorityType: "contract",
      sources: [source],
      ...overrides,
    };
  }

  function bridgeProfile(
    routes: BridgeRouteDeployment[],
    overrides: Partial<BridgeRouteRiskProfile> = {},
  ): BridgeRouteRiskProfile {
    return {
      tier: "issuer-native-burn-mint",
      summary: "The fixture has reviewed native and transfer-rail deployments.",
      reviewedAt,
      reviewer: "Fixture reviewer",
      confidence: "verified",
      sources: [source],
      routes,
      ...overrides,
    };
  }

  return { route, bridgeControl, bridgeProfile };
}

/** Searched surfaces and cited sources for a fixture no-known-incident control review. */
export function negativeReviewEvidence(
  explorerFinding = "Exact deployment's displayed events tab shows no Pause/EmergencyStop events; paused()=false at pinned block 123 with timestamp 2026-10-07T13:00:00Z.",
) {
  const status = "https://example.com/issuer-status", explorer = "https://example.com/explorer-events", tracker = "https://example.com/incident-tracker";
  return {
    searchedSurfaces: [
      { kind: "issuer-status", url: status, finding: "Issuer status and announcements searched for this asset and chain; no known control incident." },
      { kind: "explorer-events", url: explorer, finding: explorerFinding },
      { kind: "incident-tracker", url: tracker, finding: "DefiLlama hacks, rekt.news and rail-provider security disclosures searched by issuer, asset, rail and chain; no known affected control." },
    ],
    sources: [
      { label: "Primary status", url: status, observedAt: "2026-10-07T14:00:00Z", location: "Status archive", excerpt: "Operational" },
      { label: "Exact explorer and pinned emergency read", url: explorer, observedAt: "2026-10-07T14:00:00Z", location: "Creation timestamp 2024-01-01; events tab; block 123", excerpt: "No displayed emergency event; paused=false." },
      { label: "Incident and rail searches", url: tracker, observedAt: "2026-10-07T14:00:00Z", location: "Issuer/asset/rail/chain search results", excerpt: "No known affected control found." },
    ],
  };
}
