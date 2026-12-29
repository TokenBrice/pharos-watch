import { SAFETY_SCORE_V9_EVALUATION_BUILD_DIGEST } from "@shared/data/safety-score-v9/evaluation-build-manifest-v1";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import { computeReportCardsRegistryFingerprint } from "@shared/lib/report-cards-fixed-input-identity";
import type { SafetyScoreV9CurrentCard, V9ReserveCompositionAdmission } from "@shared/types/safety-score-v9-public";
import type { V9ExtensionRegistryMeta } from "./extension";
import { V9_ACCESS_EVIDENCE_MAX_AGE_SEC } from "@shared/lib/safety-score-v9/access-posture";
import {
  evaluateValidatedV9FactSet,
  evaluateValidatedV9FactSetForPublication,
  V9AssetEvaluationError,
  type V9EvaluatedSet,
  type V9EvaluatedAsset,
  type V9ProjectedEvaluatedSet,
} from "@shared/lib/safety-score-v9/evaluate-set";
import { testedExitInput, type V9ExitHolderEligibility } from "@shared/lib/safety-score-v9/exit";
import { isHeldExitExecutionCertificate } from "@shared/lib/safety-score-v9/exit-execution";
import { DEX_ROUTE_SOURCE_CAPABILITIES } from "@shared/lib/p4-exit-route-capability-policy";
import {
  assertV9ValidatedPolicyEnvelope,
  loadV9CandidateMethodologyPolicy,
  V9_CANDIDATE_POLICY_V1,
} from "@shared/lib/safety-score-v9/policy";
import { compareText, domainDigest } from "@shared/lib/safety-score-v9/primitives";
import type { V9DocumentationAssetFacts, V9DocumentationClassification, V9DocumentationPillarWitness } from "@shared/lib/safety-score-v9/documentation";
import { createV9OpenEvidenceCounter, type V9OpenEvidenceCounter } from "@shared/lib/safety-score-v9/open-questions";
import { deepFreeze } from "@shared/types/safety-score-v9-immutable";
import {
  buildSafetyScoreV9Response,
  buildV9DocumentationCarriers,
  collectV9DocumentationGapIds,
  createSafetyScoreV9ResponseProjector,
  V9PublicCardProjectionError,
  type V9DocumentationCarrierCard,
  type V9PublicCardProjectionInput,
  type V9PublicResponseProjector,
} from "@shared/lib/safety-score-v9/public";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import type {
  CompiledV9FactSetV3,
  V9BridgeJoinDiagnosticsV1,
} from "@shared/types/safety-score-v9-facts";
import type {
  SafetyScoreV9CurrentResponse,
  SafetyScoreV9EvidenceFreshness,
} from "@shared/types/safety-score-v9-public";
import type { V9ValidatedPolicyEnvelope } from "@shared/types/safety-score-v9";
import {
  type V9QuarantineLogger,
  compileSafetyScoreV9FactSetWithIsolationFromValidatedExtension,
  compileSafetyScoreV9FactSetFromExtensionSource,
  materializeSafetyScoreV9FactSetExtension,
  type SafetyScoreV9FactSetExtensionV2,
  type V9AssetQuarantine,
  type SafetyScoreV9LiveWithheldCompilation,
} from "./fact-set";
import { buildSafetyScoreV9BaselineExtensionFromNormalizedInput, createSafetyScoreV9BaselineExtensionSource } from "./extension";
import type { BuildSafetyScoreV9BaselineExtensionOptions } from "./extension";
import type { SafetyScoreV9TransferMaterialityGeneration } from "./transfer-materiality";
import {
  normalizeSafetyScoreV9CompilerInput,
  type SafetyScoreV9CompilerInput,
} from "./native-input";
import { SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC } from "./consumer-freshness";
import {
  buildV9CandidateIdentity,
  SafetyScoreV9CompilerFactSchemaIdentityV1Schema,
  SafetyScoreV9ProducerCapabilityIdentityV1Schema,
  computeSafetyScoreV9CompilerFactSchemaDigest,
  computeSafetyScoreV9ProducerCapabilityDigest,
  type SafetyScoreV9CompilerFactSchemaIdentityV1,
  type SafetyScoreV9ProducerCapabilityIdentityV1,
  type SafetyScoreV9CandidateIdentityV1,
} from "./candidate-identity";
import { applySafetyScoreV9GradeHysteresis } from "@shared/lib/safety-score-v9/grade-hysteresis";
import {
  resolveMeasuredExitExpiry,
  type BuildAcceptedBaselineVerifiedEmptyOptions,
  type SafetyScoreV9AcceptedPublicationBaseline,
  type SafetyScoreV9DexExpiryWitness,
  type SafetyScoreV9ExpiredMeasuredExitRoutes,
  type SafetyScoreV9InternalExitRouteSummary,
  type SafetyScoreV9WeakExitState,
} from "./publication-assessment";

// Rollout UTC epoch seconds (2026-11-20T08:00:00Z); earlier fixed scoring clocks omit the diagnostic.
export const RESERVE_COMPOSITION_ADMISSION_ACTIVATION_SEC: number | null = 1795161600;

export interface BuildSafetyScoreV9CandidateInput {
  logQuarantine?: V9QuarantineLogger;
  fixedInput: unknown;
  publishedAtSec: number;
  extension?: unknown;
  policy?: V9ValidatedPolicyEnvelope;
  releaseCandidateId?: string;
  /** Explicit override for replay and regression tests. */
  includeReserveCompositionAdmission?: boolean;
  /** Exact replay only: reconstruct diagnostics omitted from the retained extension. */
  rederiveRetainedReserveCompositionAdmission?: boolean;
  transferMaterialityGeneration?: SafetyScoreV9TransferMaterialityGeneration | null;
  /**
   * Replay-only: accept a capture whose registry fingerprint does not match the
   * local registry. Only applies when deriving the baseline extension. See
   * `BuildSafetyScoreV9BaselineExtensionOptions.allowRegistryMismatch`.
   */
  allowRegistryMismatch?: boolean;
  registry?: Pick<BuildSafetyScoreV9BaselineExtensionOptions, "metaById" | "registryFingerprint" | "reviewedTransferFacts" | "readNegativeIncidentReviews" | "mechanismOverlays">;
  /**
   * v10.39 lane closure inputs, assembled once by the caller: admitted
   * certificate chains per lane and the reviewed lane descriptors. Omitted keeps
   * the closure inert (no certificate read, no `none`).
   */
  laneIncidentCertificates?: BuildSafetyScoreV9BaselineExtensionOptions["laneIncidentCertificates"];
  laneEmitterDescriptors?: BuildSafetyScoreV9BaselineExtensionOptions["laneEmitterDescriptors"];
  /**
   * 10.35 asset-local measured-route expiry: the prior accepted baseline and the
   * input's embedded-window projection. Detected assets are quarantined and the
   * cohort recompiled; omitted only by callers without accepted context.
   */
  measuredExitExpiry?: {
    routes: SafetyScoreV9ExpiredMeasuredExitRoutes;
    acceptedPublication: SafetyScoreV9AcceptedPublicationBaseline | null;
  };
  /**
   * 10.50 prior accepted baseline for bounded verified-empty Exit ceilings.
   * When omitted, falls back to `measuredExitExpiry?.acceptedPublication`.
   */
  acceptedPublication?: SafetyScoreV9AcceptedPublicationBaseline | null;
  /** Operator-only reuse context; never supplied by the production publisher. */
  liveWithheldCompilation?: {
    source: SafetyScoreV9LiveWithheldCompilation;
    assetId: string;
  };
}

export interface BuildSafetyScoreV9CandidateFromNormalizedInput extends Omit<
  BuildSafetyScoreV9CandidateInput,
  "fixedInput"
> {
  fixedInput: Readonly<SafetyScoreV9CompilerInput>;
}

export interface SafetyScoreV9FixedInputOwner {
  value: Readonly<SafetyScoreV9CompilerInput> | null;
  reload: () => Readonly<SafetyScoreV9CompilerInput>;
}

type BuildSafetyScoreV9CandidateFromOwnedInput = Omit<BuildSafetyScoreV9CandidateFromNormalizedInput, "fixedInput"> & {
  fixedInputOwner: SafetyScoreV9FixedInputOwner;
};

export interface SafetyScoreV9CandidatePipelineResult {
  fixedInput: Readonly<SafetyScoreV9CompilerInput>;
  extension: Readonly<SafetyScoreV9FactSetExtensionV2>;
  compiledFacts: Readonly<CompiledV9FactSetV3>;
  evaluatedSet: Readonly<V9EvaluatedSet>;
  candidate: Readonly<SafetyScoreV9CurrentResponse>;
  compilerFactSchemaIdentity: Readonly<SafetyScoreV9CompilerFactSchemaIdentityV1>;
  compilerFactSchemaDigest: string;
  producerCapabilityIdentity: Readonly<SafetyScoreV9ProducerCapabilityIdentityV1>;
  producerCapabilityDigest: string;
  candidateIdentity: Readonly<SafetyScoreV9CandidateIdentityV1>;
  quarantines: readonly V9AssetQuarantine[];
  quarantineAffectedAssetIds: readonly string[];
  bridgeJoinDiagnostics: readonly SafetyScoreV9BridgeJoinDiagnostic[];
  measuredExitExpiry: SafetyScoreV9MeasuredExitExpiryResult;
  verifiedEmptyExitBaselineOptions: BuildAcceptedBaselineVerifiedEmptyOptions;
  /** Pre-projection Backing scores of internally rated ungraded tokenized funds for the lender-collateral projection. */
  lenderCollateralBackingScoresByAssetId: Readonly<Record<string, number>>;
}

export interface SafetyScoreV9PublicationResult {
  candidate: Readonly<SafetyScoreV9CurrentResponse>;
  compilerFactSchemaDigest: string;
  producerCapabilityDigest: string;
  quarantines: readonly V9AssetQuarantine[];
  quarantineAffectedAssetIds: readonly string[];
  bridgeJoinDiagnostics: readonly SafetyScoreV9BridgeJoinDiagnostic[];
  measuredExitExpiry: SafetyScoreV9MeasuredExitExpiryResult;
  verifiedEmptyExitBaselineOptions: BuildAcceptedBaselineVerifiedEmptyOptions;
  /** Pre-projection Backing scores of internally rated ungraded tokenized funds for the lender-collateral projection. */
  lenderCollateralBackingScoresByAssetId: Readonly<Record<string, number>>;
}

/** Quarantined expired-route assets and the witnesses the next baseline retains. */
export interface SafetyScoreV9MeasuredExitExpiryResult {
  assetIds: readonly string[];
  witnessesByAssetId: Readonly<Record<string, SafetyScoreV9DexExpiryWitness[]>>;
}

export function measuredExitExpiryMessage(witnesses: readonly SafetyScoreV9DexExpiryWitness[], clockSec: number): string {
  return `dex-stale: exitRouteObservations.observationHistory.observationWindowEndedAt expired; ${witnesses.map((witness) =>
    `route ${witness.routeId} generation ${witness.dexGenerationId} window ended ${witness.observationWindowEndedAt}, ` +
      `clock ${clockSec}, budget ${witness.freshnessMaxSec}s`).join("; ")}`;
}

export type SafetyScoreV9BridgeJoinDiagnostic = V9BridgeJoinDiagnosticsV1 & {
  assetId: string;
};

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(compareText);
}

export function quarantineAffectedAssetIds(
  factSet: { assets: readonly Pick<CompiledV9FactSetV3["assets"][number], "assetId" | "dependencies">[] },
  quarantines: readonly V9AssetQuarantine[],
): string[] {
  const affected = new Set(
    quarantines.map((quarantine) => quarantine.assetId),
  );
  let added = true;
  while (added) {
    added = false;
    for (const asset of factSet.assets) {
      if (
        affected.has(asset.assetId) ||
        !asset.dependencies.edges.some((edge) =>
          affected.has(edge.upstreamAssetId),
        )
      ) {
        continue;
      }
      affected.add(asset.assetId);
      added = true;
    }
  }
  return [...affected].sort(compareText);
}

function publicExitHolderEligibility(
  holderAccess: CompiledV9FactSetV3["assets"][number]["exitRoutes"][number]["holderAccess"],
): V9ExitHolderEligibility {
  switch (holderAccess) {
    case "permissionless":
    case "retail-open":
      return "any-holder";
    case "institutional-eligible":
      return "verified-customer";
    case "verified-customer-neutral":
      return "verified-customer-neutral";
    case "allowlisted":
      return "whitelisted-primary";
    case "issuer-only":
      return "issuer-discretionary";
    case "unknown":
      return "unknown";
  }
}

// The public capacity and the internal weak Exit witness share one route clock,
// including for ungraded funds whose public breakdown is withheld.
function routeObservedAtSec(
  route: CompiledV9FactSetV3["assets"][number]["exitRoutes"][number],
  evidenceById: ReadonlyMap<string, CompiledV9FactSetV3["assets"][number]["evidence"][number]>,
): number | null {
  const rows = route.status.evidenceRefIds.map((id) => evidenceById.get(id));
  const observation = rows.find((item) =>
    item?.sourceId === "report-cards-dex-route-observation" ||
    item?.sourceId === "report-cards-redemption-route-observation" ||
    item?.sourceId === "safety-score-v9-retained-route-overlay",
  );
  return (observation ?? rows.find((item) => item !== undefined))?.observedAtSec ?? null;
}

export function publicDisplayMetadata(
  asset: CompiledV9FactSetV3["assets"][number],
  metaById: ReadonlyMap<string, V9ExtensionRegistryMeta>,
  clockSec: number,
) {
  const labels: Record<string, string> = {
    mint: "Native mint authority",
    "mint:binding": "Native mint authority",
    "mint:upgrade": "Upgrade authority",
    "mint:savings-rate": "Savings-rate authority",
    oracle: "Oracle design",
    "bridge:native": "Native deployment",
    "bridge:unverified": asset.economicControlReview.bridge.lapsedReview === true ||
        asset.economicControlReview.bridge.routes.some((route) => route.lapsedReview === true)
      ? "Bridge review lapsed (capped at 45)"
      : "Unverified bridge controls",
    "reserve:concentration": "Reserve concentration",
    "reserve:unclassified-residual": "Unclassified reserve exposure",
  };
  for (const exposure of asset.reserveExposures) {
    labels[`reserve:${exposure.exposureKey}`] = exposure.name;
  }
  const routeBaseLabel = (
    route: CompiledV9FactSetV3["assets"][number]["exitRoutes"][number],
  ): string => {
    if (route.lane === "dex") {
      const encodedChain = /(?:^|:)([a-z0-9-]+)%3a/i.exec(route.routeId)?.[1];
      if (encodedChain === undefined) return route.routeFamily === "dex-orderbook" ? "DEX order book" : "DEX AMM";
      const chain = encodedChain.replace(/-/g, " ").replace(/\b\w/g, (character) => character.toUpperCase());
      return `${chain} ${route.routeFamily === "dex-orderbook" ? "order book" : "AMM"}`;
    }
    const semanticKinds = [
      ["collateral-redeem", "Collateral redemption"],
      ["psm-swap", "PSM swap"],
      ["basket-redeem", "Basket redemption"],
      ["stablecoin-redeem", "Stablecoin redemption"],
      ["offchain-issuer", "Issuer redemption"],
      ["mint-redeem", "Mint and redemption"],
    ] as const;
    return semanticKinds.find(([token]) => route.routeId.includes(token))?.[1] ??
      (route.routeFamily === "protocol-redemption" ? "Protocol redemption" : "Issuer redemption");
  };
  const routeLabels = asset.exitRoutes
    .map((route) => ({ route, base: routeBaseLabel(route) }))
    .sort((left, right) => compareText(left.route.routeKey, right.route.routeKey));
  const labelTotals = new Map<string, number>();
  for (const { base } of routeLabels) labelTotals.set(base, (labelTotals.get(base) ?? 0) + 1);
  const labelIndexes = new Map<string, number>();
  for (const { route, base } of routeLabels) {
    const index = (labelIndexes.get(base) ?? 0) + 1;
    labelIndexes.set(base, index);
    const certificate = route.executionCertificate;
    const heldHours = certificate && isHeldExitExecutionCertificate(certificate, V9_CANDIDATE_POLICY_V1)
      ? Math.max(1, Math.round((clockSec - certificate.observedAtSec) / 3_600)) : null;
    labels[route.routeKey] = `${base}${(labelTotals.get(base) ?? 0) > 1 ? ` ${index}` : ""}${
      heldHours === null ? "" : ` (last good reading, ${heldHours} ${heldHours === 1 ? "hour" : "hours"} old)`}`;
  }
  const evidenceById = new Map(
    asset.evidence.map((evidence) => [evidence.evidenceId, evidence]),
  );
  const exitRouteDetails = Object.fromEntries(
    asset.exitRoutes.map((route) => {
      const chain = route.failureDomains.find((domain) => domain.kind === "chain")?.key ?? null;
      const protocol = route.failureDomains.find(
        (domain) => domain.kind === "dex-protocol" || domain.kind === "redemption-rail",
      )?.key ?? null;
      const scopedPool = route.routeId
        .split(":")
        .map((part) => {
          try {
            return decodeURIComponent(part);
          } catch {
            return part;
          }
        })
        .find((part) => chain !== null && part.startsWith(`${chain.toLowerCase()}:`));
      const conversionPoint = route.retainsInputExposure && route.coverageClass !== "diagnostic" && route.status.observationState === "known" &&
        route.output.status.observationState === "known" && route.request
        ? route.capacityCurve.find((point) => point.requestedNotionalUsd === route.request!.requestedNotionalUsd &&
            point.maxCostBps === route.request!.maxCostBps)
        : undefined;
      const conversionInput = conversionPoint ? testedExitInput(route, conversionPoint) : undefined;
      return [
        route.routeKey,
        {
          payoutAssets: route.output.assetKeys.length === 0 ? null : route.output.assetKeys.map((key) => {
            const symbol = metaById.get(key)?.symbol;
            return symbol ? { key, symbol } : { key };
          }),
          ...(route.retainsInputExposure ? { conversion: {
            evidenceKind: route.evidenceKind,
            inputCapacityUsd: conversionInput?.inputCapacityUsd ?? null,
            requestedNotionalUsd: conversionPoint?.requestedNotionalUsd ?? null,
            ...(conversionInput && conversionInput.testedNotionalUsd !== conversionPoint?.requestedNotionalUsd
              ? { testedNotionalUsd: conversionInput.testedNotionalUsd } : {}),
            maxCostBps: conversionPoint?.maxCostBps ?? null,
          } } : {}),
          chain,
          protocol,
          poolId: scopedPool?.slice(scopedPool.indexOf(":") + 1) ?? null,
          evidenceKind: route.evidenceKind,
          observedAtSec: routeObservedAtSec(route, evidenceById),
        },
      ];
    }),
  );
  return {
    labels,
    exitHolderEligibility: Object.fromEntries(
      asset.exitRoutes.map((route) => [
        route.routeKey,
        publicExitHolderEligibility(route.holderAccess),
      ]),
    ),
    exitRouteDetails,
  };
}

export function compilerFactSchemaIdentity(
  fixedInput: SafetyScoreV9CompilerInput,
  extension: SafetyScoreV9FactSetExtensionV2,
  compiledFacts: Pick<CompiledV9FactSetV3, "schemaVersion">,
): SafetyScoreV9CompilerFactSchemaIdentityV1 {
  return SafetyScoreV9CompilerFactSchemaIdentityV1Schema.parse({
    schemaVersion: 1,
    fixedInputSchemaVersion: fixedInput.schemaVersion,
    factExtensionSchemaVersion: extension.schemaVersion,
    compiledFactSchemaVersion: compiledFacts.schemaVersion,
    compiledFactSchemaCapabilities: [
      "canonical-chain-supply-distribution.v1",
      "canonical-lock-mint-supply-attribution.v1",
      "exit-route-modeled-confidence.v1",
      "fact-gap-cause-proofs.v1",
      "governed-issuance.v1",
      "journaled-cdp-shock-coverage.v1",
      "morpho-lender-collateral-book.v1",
      "reviewed-deployment-unit-supply-attribution.v1",
      "reviewed-transfer-deployments.v1",
      "wrapper-local-facts.v1",
    ],
    compilerAdapter: "exact-fixed-input-to-v9-facts.v3",
    evaluationBuildDigest: SAFETY_SCORE_V9_EVALUATION_BUILD_DIGEST,
  });
}

export function producerCapabilityIdentity(
  fixedInput: SafetyScoreV9CompilerInput,
  extension: SafetyScoreV9FactSetExtensionV2,
): SafetyScoreV9ProducerCapabilityIdentityV1 {
  return SafetyScoreV9ProducerCapabilityIdentityV1Schema.parse({
    schemaVersion: 1,
    inputContractVersions: {
      fixedInput: fixedInput.schemaVersion,
      factExtension: extension.schemaVersion,
    },
    sourceAdapters: {
      registry: "fixed-input.registry.v1",
      dexExitRoutes: "fixed-input.dex-exit-observations.v2",
      redemptionExitRoutes: "fixed-input.redemption-exit-observations.v2",
      liveReserves: "fixed-input.live-reserves.v1",
      chainSupply: "fixed-input.usd-circulating-supply.v4",
      peg: "fixed-input.peg-summary.v1",
      researchOverlays: "v9-fact-extension.review-overlays.v4",
      shockCoverage: "journal-registry.cdp-shock-coverage.v1",
      lenderBook: "fixed-input.morpho-lender-book.v1",
      lenderCollateralBacking: "fixed-input.previous-accepted-backing.v1",
    },
    scoreBearingMethodologyVersions: {
      dexExitRoutes: sortedUnique(fixedInput.inputMethodologyVersions.dexLiquidity),
      redemptionExitRoutes: sortedUnique(fixedInput.inputMethodologyVersions.redemptionBackstop),
      peg: sortedUnique(fixedInput.inputMethodologyVersions.pegScore),
    },
    dexRouteCapabilityMatrixVersions: [
      `declared-source-capabilities:v1:${domainDigest(
        "safety-score-v9.dex-route-source-capabilities.v1",
        DEX_ROUTE_SOURCE_CAPABILITIES,
      )}`,
    ],
    freshnessPolicySec: {
      dexExitRoutes: extension.routeFreshness.dexMaxAgeSec,
      redemptionExitRoutes: extension.routeFreshness.redemptionMaxAgeSec,
      // Documented-terms freshness governs score-eligible redemption evidence
      // and must be capability-bound (VER-011).
      documentedTermsExitRoutes: extension.routeFreshness.documentedTermsMaxAgeSec,
      accessReviews: V9_ACCESS_EVIDENCE_MAX_AGE_SEC,
      liveReserves: extension.sources.liveReserves.maxAgeSec,
      lenderBook: V9_CANDIDATE_POLICY_V1.policy.semantic.backing.lenderCollateralBook.observationMaxAgeSec,
      lenderCollateralBacking: SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC,
      chainSupply: extension.sources.chainSupply.maxAgeSec,
      peg: extension.sources.peg.maxAgeSec,
      researchOverlays: extension.sources.researchOverlays.maxAgeSec,
    },
  });
}

export function buildV9VerifiedEmptyExitBaselineOptions(input: {
  envelope: V9ValidatedPolicyEnvelope;
  verifiedEmptyExitByAssetId: BuildAcceptedBaselineVerifiedEmptyOptions["priorVerifiedEmptyExitByAssetId"];
  dexObservedAtSec: ReadonlyMap<string, number | null>;
  internalVerifiedEmptyExitState: ReadonlyMap<string, "verified-empty" | "positive-route">;
  weakExitState: Iterable<readonly [string, SafetyScoreV9WeakExitState]>;
}): BuildAcceptedBaselineVerifiedEmptyOptions {
  const { verifiedEmptyExitByAssetId, dexObservedAtSec, internalVerifiedEmptyExitState } = input;
  const observedAtEntries = [...dexObservedAtSec]
    .filter((entry): entry is [string, number] => entry[1] !== null)
    .sort(([left], [right]) => compareText(left, right));
  const weakExitStateByAssetId = Object.fromEntries(input.weakExitState);
  return {
    ...(verifiedEmptyExitByAssetId === undefined ? {} : { priorVerifiedEmptyExitByAssetId: verifiedEmptyExitByAssetId }),
    observedAtByAssetId: Object.fromEntries(observedAtEntries),
    verifiedEmptyCarryMaxAgeSec: input.envelope.policy.semantic.exit.verifiedEmptyCarryMaxAgeSec,
    ...(internalVerifiedEmptyExitState.size === 0
      ? {}
      : {
          internalExitStateByAssetId: Object.fromEntries(
            [...internalVerifiedEmptyExitState].sort(([left], [right]) => compareText(left, right)),
          ),
        }),
    ...(Object.keys(weakExitStateByAssetId).length === 0 ? {} : { weakExitStateByAssetId }),
  };
}

export function v9PolicyVersion(policy: V9ValidatedPolicyEnvelope): string {
  if (policy.policy.lifecycle !== "active" || policy.policy.releaseVersion === null) {
    throw new Error("Safety Score v9 publication requires an active release policy");
  }
  if (policy.policy.policyId !== "safety-score-v9") {
    throw new Error(`Safety Score v9 policy ID is not publication-compatible: ${policy.policy.policyId}`);
  }
  return policy.policy.releaseVersion;
}

/**
 * Public exit-pillar freshness is the age of the captured DEX liquidity input,
 * judged against the same lane bound the fact set applies
 * (`routeFreshness.dexMaxAgeSec`). Presentation only: it annotates the card and
 * never enters a score, a cap, or a candidate/publication identity digest.
 */
export function exitPillarFreshnessFromDexInput(
  clockSec: number,
  updatedAt: number | null | undefined,
  dexMaxAgeSec: number,
): SafetyScoreV9EvidenceFreshness {
  if (updatedAt == null || updatedAt > clockSec) return "unknown";
  return clockSec - updatedAt <= dexMaxAgeSec ? "current" : "stale";
}

interface V9InternalTokenizedFundState {
  lenderBackingScore: number | null;
  verifiedEmptyExitState: "verified-empty" | "positive-route" | null;
  exitRoutes: SafetyScoreV9InternalExitRouteSummary;
}

/** The weak Exit that a later run may have to hold, with the coins its measured routes pay out and its own reading. */
export function extractV9WeakExitState(
  asset: Pick<V9EvaluatedAsset, "exit">,
  facts: Pick<CompiledV9FactSetV3["assets"][number], "exitRoutes" | "evidence">,
  unknownExitScore: number,
  inputs: ReturnType<typeof projectV9PublicationAssetFacts>["exitInputs"],
): SafetyScoreV9WeakExitState | null {
  const { score, primaryRouteKey, priorVerifiedEmptyExitCeiling: held, reasons, routes } = asset.exit;
  if (held !== undefined) return held.inputMissingAtSec === undefined ? null : { heldInputMissingAtSec: held.inputMissingAtSec };
  if (score === null || score >= unknownExitScore || (primaryRouteKey === null && !reasons.includes("no-viable-exit-path"))) return null;
  const measuredKeys = new Set(routes.filter((route) => route.capacityPoint !== null).map((route) => route.routeKey));
  const measured = facts.exitRoutes.filter((route) => measuredKeys.has(route.routeKey));
  const payoutKeys = [...new Set(measured.flatMap((route) => route.output.assetKeys))].sort(compareText);
  if (payoutKeys.length === 0) return null;
  const reading = measured.find((route) => route.routeKey === primaryRouteKey) ?? measured[0]!;
  const redemptionObservedAtSec = reading.lane === "redemption"
    ? routeObservedAtSec(reading, new Map(facts.evidence.map((row) => [row.evidenceId, row])))
    : null;
  return { score, payoutKeys, sourceGenerationId: reading.sourceGenerationId,
    ...(redemptionObservedAtSec !== null ? { redemptionObservedAtSec } : {}),
    ...(inputs.chainRows ? { chainRows: true } : {}) };
}

/** Authoritative extraction of internal tokenized-fund state for baseline & lender projections. */
export function extractV9InternalTokenizedFundState(
  asset: V9EvaluatedAsset,
): V9InternalTokenizedFundState | null {
  if (asset.trace.ratingStatus === "pipeline-gap" || !isTokenizedFundId(asset.assetId)) return null;
  const backing = asset.scoreInput.pillars.backing;
  const lenderBackingScore =
    asset.trace.ratingStatus === "rated" &&
    backing.aggregationDisposition !== "excluded-a-b" &&
    backing.score !== null &&
    Number.isFinite(backing.score) &&
    backing.score >= 0 &&
    backing.score <= 100
      ? backing.score
      : null;
  const exitPillar = asset.scoreInput.pillars.exit;
  const exitDisposition = exitPillar.aggregationDisposition ?? "included";
  const isVerifiedEmpty =
    asset.trace.ratingStatus === "rated" &&
    exitPillar.score === 0 &&
    exitDisposition === "included" &&
    asset.exit.primaryRouteKey === null &&
    exitPillar.reasons.some((reason) => reason.code === "no-viable-exit-path" && reason.cause === "D");
  let verifiedEmptyExitState: "verified-empty" | "positive-route" | null = null;
  if (isVerifiedEmpty) {
    verifiedEmptyExitState = "verified-empty";
  } else if (asset.exit.primaryRouteKey !== null || asset.exit.routes.some((route) => route.included)) {
    verifiedEmptyExitState = "positive-route";
  }
  return {
    lenderBackingScore,
    verifiedEmptyExitState,
    exitRoutes: {
      primaryRouteKey: asset.exit.primaryRouteKey,
      diversificationRouteKey: asset.exit.diversificationRouteKey,
      diversificationBonus: asset.exit.diversificationBonus,
    },
  };
}

const SHARED_BOOK_ID_BY_SCOPE: Readonly<Record<string, string>> = {
  "shared-sky-maker": "sky-maker",
};

/** Capture disclosure before releasing the compiled fact graph. No scoring inputs change. */
export function publicDependencyMetadata(
  asset: CompiledV9FactSetV3["assets"][number],
  factSet: Pick<CompiledV9FactSetV3, "sourceFingerprints">,
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  meta: V9ExtensionRegistryMeta | undefined,
) {
  const live = fixedInput.liveReserveMap[asset.assetId];
  const slices = live ?? meta?.reserves ?? [];
  const reviewedSliceOf = (slice: (typeof slices)[number]) => meta?.reserves?.find((row) =>
    slice.sourceKey ? row.sourceKey === slice.sourceKey : row.name.trim().toLowerCase() === slice.name.trim().toLowerCase(),
  );
  const source = asset.dependencies.dependencyFromLive ? factSet.sourceFingerprints.liveReserves : factSet.sourceFingerprints.researchOverlays;
  const evidence = asset.evidence.filter((row) => asset.dependencies.status.evidenceRefIds.includes(row.evidenceId));
  const evidenceAsOf = evidence.length === 0 ? null : new Date(Math.max(...evidence.map((row) => row.observedAtSec)) * 1000).toISOString();
  const sourceAsOf = asset.dependencies.dependencyFromLive
    ? new Date((fixedInput.liveReserveProvenanceMap[asset.assetId]?.fetchedAt ?? source.observedAtSec) * 1000).toISOString()
    : meta?.dependencyReview?.reviewedAt ?? meta?.reserveReview?.reviewedAt ?? null;
  const dependencyProvenance = new Map(asset.dependencies.edges.map((edge) => {
    const matchingSlices = slices.filter((slice) => (slice.coinId ?? reviewedSliceOf(slice)?.coinId) === edge.upstreamAssetId);
    const contributingSlices = matchingSlices.length > 0 ? matchingSlices : meta?.reserves?.filter((slice) => slice.coinId === edge.upstreamAssetId) ?? [];
    const annotations = contributingSlices.map((slice) => slice.intermediary ?? reviewedSliceOf(slice)?.intermediary ?? null);
    const unverified = annotations.find((annotation) => annotation?.verified === false);
    const first = annotations[0] ?? null;
    const intermediary = unverified ?? (annotations.length === 0
      ? edge.intermediary ?? null
      : annotations.every((annotation) => stableJsonStringifyV1(annotation) === stableJsonStringifyV1(first)) ? first : null);
    return [edge.upstreamAssetId, {
      source: edge.dependencyType === "wrapper" && (meta?.variantOf === edge.upstreamAssetId || asset.dependencies.source === "variant") ? "variant" as const : asset.dependencies.baseSource,
      evidenceAsOf,
      intermediary,
    }] as const;
  }));
  const dependencyCoverage: NonNullable<SafetyScoreV9CurrentCard["dependencyCoverage"]> = [];
  const coveredIdentities = new Set<string>();
  const addCoverage = (label: string, id: string | undefined, share: number | null, reason: string, verified: boolean, sourceKey?: string) => {
    if (reason !== "coinId-without-depType" && id && asset.dependencies.edges.some((edge) => edge.upstreamAssetId === id)) return;
    const key = `${sourceKey ?? `${id ?? ""}\u0000${label}`}\u0000${reason}`;
    if (coveredIdentities.has(key)) return;
    coveredIdentities.add(key);
    dependencyCoverage.push({ upstreamLabel: label, upstreamAssetId: verified ? id ?? null : null, share, reason, sourceAsOf, identityVerified: verified });
  };
  for (const rejection of asset.dependencies.rejectionReasons ?? []) {
    const slice = slices[rejection.sliceIndex];
    const reviewed = slice && reviewedSliceOf(slice);
    const id = rejection.upstreamAssetId ?? slice?.coinId ?? reviewed?.coinId;
    if (id === undefined && slice?.assetClass !== "stablecoin" && !slice?.intermediary) continue;
    addCoverage(slice?.name ?? id ?? "Unresolved reserve relationship", id, rejection.share ?? (slice ? slice.pct / 100 : null), rejection.reason, rejection.reason !== "reviewed-dependency-identity-conflict" && id !== undefined && (slice?.intermediary ?? reviewed?.intermediary)?.verified !== false, slice?.sourceKey);
  }
  for (const slice of slices) {
    if (!slice.coinId) continue;
    const outside = asset.dependencies.diagnostics.issueCodes.find((code) => code === `outside-active-set:${slice.coinId}`);
    const envelope = asset.gaps.find((gap) => gap.reasonCode === "missing-reserve-composition" ||
      gap.reasonCode === "expired-reviewed-reserve-composition" || gap.reasonCode === "partial-reserve-review");
    if (outside || envelope) addCoverage(slice.name, slice.coinId, slice.pct / 100, outside ?? envelope!.reasonCode, slice.intermediary?.verified !== false, slice.sourceKey);
  }
  for (const code of asset.dependencies.diagnostics.issueCodes) {
    const idCode = /^(?:outside-active-set|invalid-serial-weight|invalid-serial-type|invalid-basket-type|invalid-role-type):(.+)$/.exec(code);
    if (!idCode) continue;
    const id = idCode[1]!;
    if (!dependencyCoverage.some((row) => row.upstreamAssetId === id && row.reason === code)) {
      const relationship = meta?.dependencies?.find((dependency) => dependency.id === id);
      addCoverage(id, id, relationship?.weight ?? null, code, true);
    }
  }
  for (const relationship of meta?.dependencies ?? []) {
    const code = asset.dependencies.diagnostics.issueCodes.find((issue) =>
      issue === "collateral-weight-exceeds-one" || (issue === "self-dependency" && relationship.id === asset.assetId),
    );
    if (code && !dependencyCoverage.some((row) => row.upstreamAssetId === relationship.id && row.reason === code)) {
      addCoverage(relationship.id, relationship.id, relationship.weight, code, true);
    }
  }
  dependencyCoverage.sort((left, right) => compareText(`${left.upstreamLabel}:${left.reason}`, `${right.upstreamLabel}:${right.reason}`));
  const supplyKnown = asset.supply.status.observationState === "known" && asset.supply.circulatingUsd !== null;
  const supplySource = Object.values(factSet.sourceFingerprints).find((identity) => identity.generationId === asset.supply.sourceGenerationId);
  const provenance = fixedInput.liveReserveProvenanceMap[asset.assetId];
  return {
    supply: {
      circulatingUsdAtEvaluation: supplyKnown ? asset.supply.circulatingUsd : null,
      asOfSec: supplyKnown ? asset.supply.replayObservation?.observedAtSec ?? supplySource?.observedAtSec ?? null : null,
      generationId: supplyKnown ? asset.supply.sourceGenerationId : null,
    },
    sharedBookId: provenance?.balanceSheetScope && provenance.sharedBookAssetIds?.includes(asset.assetId)
      ? SHARED_BOOK_ID_BY_SCOPE[provenance.balanceSheetScope] ?? null
      : null,
    dependencyProvenance,
    dependencyTypes: new Map(asset.dependencies.edges
      .filter((edge) => edge.economicRole === "serial-claim" || edge.economicRole === "basket-exposure")
      .map((edge) => [`${edge.economicRole === "serial-claim" ? "serial" : "basket"}:${edge.upstreamAssetId}`, edge.dependencyType] as const)),
    wrapperForm: asset.wrapperLocalFacts.applicability === "wrapper" ? asset.wrapperLocalFacts.form : null,
    dependencyCoverage,
  };
}

/**
 * Compile, evaluate, and project one exact V9 publication without storage,
 * network access, wall-clock access, or mutation of another publication.
 */
export function buildSafetyScoreV9Candidate(
  input: BuildSafetyScoreV9CandidateInput,
  replayScenario?: "asset-admission",
): Readonly<SafetyScoreV9CandidatePipelineResult> {
  return buildSafetyScoreV9CandidateFromNormalizedInput({
    ...input,
    fixedInput: normalizeSafetyScoreV9CompilerInput(input.fixedInput, input.registry?.metaById
      ? new Set([...input.registry.metaById].filter(([, meta]) => meta.flags?.navToken === true).map(([id]) => id))
      : undefined, replayScenario),
  });
}

export function prepareV9PublicationExtensionOptions(
  clockSec: number,
  options: BuildSafetyScoreV9BaselineExtensionOptions,
  includeReserveCompositionAdmission = RESERVE_COMPOSITION_ADMISSION_ACTIVATION_SEC !== null &&
    clockSec >= RESERVE_COMPOSITION_ADMISSION_ACTIVATION_SEC,
) {
  const reserveRejections = includeReserveCompositionAdmission
    ? new Map<string, V9ReserveCompositionAdmission>() : undefined;
  return {
    reserveRejections,
    extensionOptions: {
      ...options,
      onReserveCompositionRejected:
        reserveRejections && ((id, diagnostic) => { reserveRejections.set(id, diagnostic); }),
    } satisfies BuildSafetyScoreV9BaselineExtensionOptions,
  };
}

export function projectV9PublicationAssetFacts(
  asset: CompiledV9FactSetV3["assets"][number],
  factSet: Pick<CompiledV9FactSetV3, "sourceFingerprints">,
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  metaById: ReadonlyMap<string, V9ExtensionRegistryMeta>,
  reserveRejections: ReadonlyMap<string, V9ReserveCompositionAdmission> | undefined,
) {
  return {
    display: publicDisplayMetadata(asset, metaById, fixedInput.clockSec),
    backingFromLiveReserves: asset.reserveExposures.some((exposure) => exposure.provenance === "live"),
    dexObservedAtSec: fixedInput.dexLiqMap[asset.assetId]?.updatedAt ?? null,
    exitInputs: {
      chainRows: Object.keys(fixedInput.chainCirculatingById[asset.assetId] ?? {}).length > 0,
    },
    dependencyMetadata: {
      ...publicDependencyMetadata(asset, factSet, fixedInput, metaById.get(asset.assetId)),
      reserveCompositionAdmission: reserveRejections?.has(asset.assetId) && asset.gaps.some((gap) =>
        (gap.reasonCode === "missing-reserve-composition" || gap.reasonCode === "expired-reviewed-reserve-composition") &&
        asset.reserveStatus.gapIds.includes(gap.gapId))
        ? reserveRejections.get(asset.assetId) : undefined,
    },
  };
}

function projectCandidatePublicationFacts(
  factSet: CompiledV9FactSetV3,
  quarantines: readonly V9AssetQuarantine[],
  input: BuildSafetyScoreV9CandidateFromNormalizedInput,
  reserveRejections: ReadonlyMap<string, V9ReserveCompositionAdmission> | undefined,
) {
  const displayByAssetId = new Map<string, ReturnType<typeof publicDisplayMetadata>>();
  const scoreGradeLiveReserveIds = new Set<string>();
  const dependencyMetadataByAssetId = new Map<string, ReturnType<typeof projectV9PublicationAssetFacts>["dependencyMetadata"]>();
  const dexObservedAtSec = new Map<string, number>();
  const exitInputsByAssetId = new Map<string, ReturnType<typeof projectV9PublicationAssetFacts>["exitInputs"]>();
  const metaById = input.registry?.metaById ?? ACTIVE_META_BY_ID;
  for (const asset of factSet.assets) {
    const projected = projectV9PublicationAssetFacts(asset, factSet, input.fixedInput, metaById, reserveRejections);
    displayByAssetId.set(asset.assetId, projected.display);
    if (projected.backingFromLiveReserves) scoreGradeLiveReserveIds.add(asset.assetId);
    dependencyMetadataByAssetId.set(asset.assetId, projected.dependencyMetadata);
    if (projected.dexObservedAtSec !== null) dexObservedAtSec.set(asset.assetId, projected.dexObservedAtSec);
    exitInputsByAssetId.set(asset.assetId, projected.exitInputs);
  }
  return {
    affectedAssetIds: quarantineAffectedAssetIds(factSet, quarantines),
    displayByAssetId, scoreGradeLiveReserveIds, dependencyMetadataByAssetId, dexObservedAtSec, exitInputsByAssetId,
  };
}

const DOCUMENTATION_PILLARS = ["backing", "exit", "control"] as const;

/**
 * Documentation-classification state of one publication attempt: the union map
 * every carrier reads, compact per-card witnesses, and the counter bound to it.
 */
interface DocumentationState {
  gapIds: Map<string, V9DocumentationClassification>;
  cards: V9DocumentationCarrierCard[];
  counter: V9OpenEvidenceCounter;
}

function createDocumentationState(assets: CompiledV9FactSetV3["assets"]): DocumentationState {
  const gapIds = new Map<string, V9DocumentationClassification>();
  return {
    gapIds,
    cards: [],
    // Every carrier reads this one advancing union, so a gap classifies
    // identically in the count, the trace and the card annotation.
    counter: createV9OpenEvidenceCounter(assets, (gap) => gapIds.get(gap.gapId)?.reason ?? null),
  };
}

/**
 * Admitted-route enrichment, classified local gaps and pillar witnesses for one
 * evaluated asset. A route-scoped diagnostic is documentation only on a route the
 * evaluator admitted, so the asset joins the union once its Exit result exists.
 */
export function classifyV9DocumentationAsset(
  envelope: V9ValidatedPolicyEnvelope,
  asset: V9EvaluatedAsset,
  facts: V9DocumentationAssetFacts,
): { gaps: ReadonlyMap<string, V9DocumentationClassification>; card: { assetId: string; pillars: V9DocumentationPillarWitness[] } } {
  const admittedExitRouteKeys = new Set<string>();
  for (const route of asset.exit.routes) if (route.included) admittedExitRouteKeys.add(route.routeKey);
  return {
    gaps: collectV9DocumentationGapIds(envelope, [{ ...facts, admittedExitRouteKeys }]),
    card: {
      assetId: asset.assetId,
      pillars: DOCUMENTATION_PILLARS.map((pillar) => ({
        pillar,
        evidenceLevel: asset.scoreInput.pillars[pillar].evidenceLevel,
        limitingCauseGapIds: asset.scoreInput.pillars[pillar].limitingCauseGapIds,
      })),
    },
  };
}

/**
 * Classify one evaluated asset's gaps into the publication union. An inherited
 * witness keeps resolving at its owner (fail closed until that owner registers).
 */
function registerDocumentationAsset(
  state: DocumentationState,
  envelope: V9ValidatedPolicyEnvelope,
  asset: V9EvaluatedAsset,
  facts: V9DocumentationAssetFacts,
): void {
  const { gaps, card } = classifyV9DocumentationAsset(envelope, asset, facts);
  for (const [gapId, classification] of gaps) state.gapIds.set(gapId, classification);
  // Keep only classified ids and witnesses, not the evaluator's current shard.
  state.cards.push({ ...card, localDocumentationGapIds: new Set(gaps.keys()) });
}

/** Count after registration so inherited gaps use the advancing owner union. */
function countDocumentationCard(state: DocumentationState, asset: V9EvaluatedAsset): void {
  state.counter.add(asset);
}

/** Trusted runtime entrypoint for an already normalized exact input. */
function buildSafetyScoreV9CandidateFromNormalizedInput(
  input: BuildSafetyScoreV9CandidateFromNormalizedInput,
): Readonly<SafetyScoreV9CandidatePipelineResult> {
  return deepFreeze(buildSafetyScoreV9CandidatePipeline({
    ...input,
    fixedInputOwner: { value: input.fixedInput, reload: () => input.fixedInput },
  }, true));
}

/**
 * Compact runtime projection for the canonical publisher. Full pipeline state is
 * retained only by replay and verification callers.
 */
export function buildSafetyScoreV9PublicationFromNormalizedInput(
  input: BuildSafetyScoreV9CandidateFromNormalizedInput,
): Readonly<SafetyScoreV9PublicationResult> {
  return buildSafetyScoreV9PublicationFromOwnedInput({
    ...input,
    fixedInputOwner: { value: input.fixedInput, reload: () => input.fixedInput },
  });
}

export function buildSafetyScoreV9PublicationFromOwnedInput(
  input: BuildSafetyScoreV9CandidateFromOwnedInput,
): Readonly<SafetyScoreV9PublicationResult> {
  return deepFreeze(buildSafetyScoreV9CandidatePipeline(input, false));
}

function buildSafetyScoreV9CandidatePipeline(
  input: BuildSafetyScoreV9CandidateFromOwnedInput,
  retainIntermediates: true,
): SafetyScoreV9CandidatePipelineResult;
function buildSafetyScoreV9CandidatePipeline(
  input: BuildSafetyScoreV9CandidateFromOwnedInput,
  retainIntermediates: false,
): SafetyScoreV9PublicationResult;
function buildSafetyScoreV9CandidatePipeline(
  input: BuildSafetyScoreV9CandidateFromOwnedInput,
  retainIntermediates: boolean,
): SafetyScoreV9CandidatePipelineResult | SafetyScoreV9PublicationResult {
  if (!Number.isInteger(input.publishedAtSec) || input.publishedAtSec < 0) {
    throw new Error("Safety Score v9 publication time must be a non-negative integer");
  }

  let fixedInput = input.fixedInputOwner.value;
  if (fixedInput === null) throw new Error("Safety Score v9 compiler input was already released");
  if (
    fixedInput.captureKind !== "native-v9-inputs" &&
    fixedInput.captureKind !== "exact-publication-inputs"
  ) {
    throw new Error("Safety Score v9 publication evaluation requires exact publication inputs");
  }
  if (input.publishedAtSec < fixedInput.clockSec) {
    throw new Error("Safety Score v9 publication cannot predate its evidence clock");
  }

  const policy = input.policy ?? loadV9CandidateMethodologyPolicy(fixedInput.clockSec);
  assertV9ValidatedPolicyEnvelope(policy);
  const policyVersion = v9PolicyVersion(policy);
  const clockSec = fixedInput.clockSec;
  const { extensionOptions, reserveRejections } = prepareV9PublicationExtensionOptions(clockSec, {
    ...input.registry,
    ...(input.allowRegistryMismatch === true ? { allowRegistryMismatch: true } : {}),
    transferMaterialityGeneration: input.transferMaterialityGeneration ?? null,
    ...(input.laneIncidentCertificates === undefined ? {} : { laneIncidentCertificates: input.laneIncidentCertificates }),
    ...(input.laneEmitterDescriptors === undefined ? {} : { laneEmitterDescriptors: input.laneEmitterDescriptors }),
  }, input.includeReserveCompositionAdmission);
  const materializeCandidateExtension = (fixedInput: Readonly<SafetyScoreV9CompilerInput>) =>
    materializeSafetyScoreV9FactSetExtension(fixedInput, input.extension ??
      buildSafetyScoreV9BaselineExtensionFromNormalizedInput(fixedInput, extensionOptions));
  const streamExtension = !retainIntermediates && input.extension === undefined && input.liveWithheldCompilation === undefined;
  let extensionSource = streamExtension ? createSafetyScoreV9BaselineExtensionSource(fixedInput, extensionOptions) : null;
  let extension: SafetyScoreV9FactSetExtensionV2 | null = extensionSource?.extension ?? materializeCandidateExtension(fixedInput);
  if (input.extension !== undefined && reserveRejections && input.rederiveRetainedReserveCompositionAdmission &&
    !input.allowRegistryMismatch &&
    (input.registry?.registryFingerprint ?? computeReportCardsRegistryFingerprint()) === fixedInput.registryFingerprint &&
    fixedInput.activeAssetIds.every((id) => (extensionOptions.metaById ?? ACTIVE_META_BY_ID).has(id))) {
    // Retained extensions omit diagnostics. Rerun admission without retaining the derived assets.
    const assets = createSafetyScoreV9BaselineExtensionSource(fixedInput, extensionOptions).assets();
    while (!assets.next().done) { /* Collect the rejection callbacks. */ }
  }
  // Read the DEX lane bound off the materialized extension so the card can
  // never drift from the bound the exit evidence itself was judged against;
  // the extension graph is released below.
  const dexExitRouteMaxAgeSec = extension.routeFreshness.dexMaxAgeSec;
  const retainedBridgeJoinDiagnostics = extension.assets
    .flatMap((asset) => {
      const diagnostics = asset.economicControlReview?.bridge.diagnostics;
      return diagnostics === undefined
        ? []
        : [{ assetId: asset.assetId, ...diagnostics }];
    })
    .sort((left, right) => compareText(left.assetId, right.assetId));
  const effectiveAcceptedPublication = input.acceptedPublication ?? input.measuredExitExpiry?.acceptedPublication ?? null;
  const verifiedEmptyExitByAssetId = effectiveAcceptedPublication?.verifiedEmptyExitByAssetId;
  const compileFacts = (extension: SafetyScoreV9FactSetExtensionV2, failures?: ReadonlyMap<string, string>):
    ReturnType<typeof compileSafetyScoreV9FactSetWithIsolationFromValidatedExtension> |
    ReturnType<typeof compileSafetyScoreV9FactSetFromExtensionSource> =>
    extensionSource !== null
      ? compileSafetyScoreV9FactSetFromExtensionSource(fixedInput!, extensionSource, failures, verifiedEmptyExitByAssetId, input.logQuarantine)
      : input.liveWithheldCompilation === undefined
      ? compileSafetyScoreV9FactSetWithIsolationFromValidatedExtension(
        fixedInput!, extension, failures, !retainIntermediates, { verifiedEmptyExitByAssetId, metaById: extensionOptions.metaById, logQuarantine: input.logQuarantine },
      )
      : input.liveWithheldCompilation.source.compile(
        fixedInput!, extension, input.liveWithheldCompilation.assetId, failures, !retainIntermediates,
      );
  let compilation: ReturnType<typeof compileFacts> | null =
    compileFacts(extension);
  const bridgeJoinDiagnostics = "bridgeJoinDiagnostics" in compilation
    ? compilation.bridgeJoinDiagnostics : retainedBridgeJoinDiagnostics;
  let compiledFacts: CompiledV9FactSetV3 | null = compilation.factSet;
  // Open-evidence counting and the documentation carriers derive at build time
  // from the compiled gap table plus each evaluated card; the classifier is the
  // single authority (T2/DOC-3), never a scoring module.
  let documentation = createDocumentationState(compiledFacts.assets);
  const compilerIdentity = compilerFactSchemaIdentity(fixedInput, extension, compiledFacts);
  const compilerFactSchemaDigest = computeSafetyScoreV9CompilerFactSchemaDigest(compilerIdentity);
  const capabilityIdentity = producerCapabilityIdentity(fixedInput, extension);
  const producerCapabilityDigest = computeSafetyScoreV9ProducerCapabilityDigest(capabilityIdentity);
  if (!retainIntermediates) extension = null;
  const evaluationFailures = new Map<string, string>();
  let quarantines = compilation.quarantines;
  let publicationFacts = projectCandidatePublicationFacts(compiledFacts, quarantines, { ...input, fixedInput }, reserveRejections);
  compilation = null;
  if (!retainIntermediates) {
    extensionSource = null;
    fixedInput = null;
    input.fixedInputOwner.value = null;
  }
  let evaluatedSet: Readonly<V9EvaluatedSet> | null = null;
  let publication: {
    candidate: SafetyScoreV9CurrentResponse;
    candidateIdentity: SafetyScoreV9CandidateIdentityV1;
    retained: { extension: SafetyScoreV9FactSetExtensionV2; compiledFacts: CompiledV9FactSetV3; evaluatedSet: Readonly<V9EvaluatedSet> } | null;
  } | null = null;
  const internalLenderBackingScores = new Map<string, number>();
  const internalVerifiedEmptyExitState = new Map<string, "verified-empty" | "positive-route">();
  const internalExitRoutes = new Map<string, SafetyScoreV9InternalExitRouteSummary>();
  const weakExitState = new Map<string, SafetyScoreV9WeakExitState>();
  const recordInternalExitState = (asset: V9EvaluatedAsset, facts: CompiledV9FactSetV3["assets"][number]): void => {
    const weakExit = extractV9WeakExitState(asset, facts, policy.policy.semantic.unknownQuality.exit.U, publicationFacts.exitInputsByAssetId.get(asset.assetId)!);
    if (weakExit !== null) weakExitState.set(asset.assetId, weakExit);
    const state = extractV9InternalTokenizedFundState(asset);
    if (state === null) return;
    if (state.lenderBackingScore !== null) {
      internalLenderBackingScores.set(asset.assetId, state.lenderBackingScore);
    }
    if (state.verifiedEmptyExitState !== null) {
      internalVerifiedEmptyExitState.set(asset.assetId, state.verifiedEmptyExitState);
    }
    internalExitRoutes.set(asset.assetId, state.exitRoutes);
  };
  const recompile = () => {
    internalLenderBackingScores.clear();
    internalVerifiedEmptyExitState.clear();
    internalExitRoutes.clear();
    weakExitState.clear();
    fixedInput = input.fixedInputOwner.value ?? input.fixedInputOwner.reload();
    input.fixedInputOwner.value = fixedInput;
    extensionSource = streamExtension ? createSafetyScoreV9BaselineExtensionSource(fixedInput, extensionOptions) : null;
    const retryExtension = extension ?? extensionSource?.extension ?? materializeCandidateExtension(fixedInput);
    compilation =
      compileFacts(retryExtension, evaluationFailures);
    compiledFacts = compilation.factSet;
    documentation = createDocumentationState(compiledFacts.assets);
    quarantines = compilation.quarantines;
    publicationFacts = projectCandidatePublicationFacts(compiledFacts, quarantines, { ...input, fixedInput }, reserveRejections);
    compilation = null;
    if (!retainIntermediates) {
      extensionSource = null;
      fixedInput = null;
      input.fixedInputOwner.value = null;
    }
  };
  const expiryWitnesses = new Map<string, SafetyScoreV9DexExpiryWitness[]>();
  // An asset whose evaluation or public card violates its contract is
  // quarantined and the cohort recompiled (R8), never the whole attempt.
  // 10.35: so is an asset whose post-hysteresis card relies on, or (via a
  // retained witness) formerly relied on, expired measured DEX history;
  // quarantine is monotonic until no new asset is detected.
  while (true) {
    try {
      if (retainIntermediates) {
        evaluatedSet = evaluateValidatedV9FactSet(compiledFacts!, policy);
        // Classify the whole cohort before the first card is counted, so even an
        // inherited (foreign) witness resolves at its owner.
        const factsById = new Map(compiledFacts!.assets.map((asset) => [asset.assetId, asset]));
        for (const asset of evaluatedSet.assets) {
          recordInternalExitState(asset, factsById.get(asset.assetId)!);
          registerDocumentationAsset(documentation, policy, asset, factsById.get(asset.assetId)!);
        }
        for (const asset of evaluatedSet.assets) countDocumentationCard(documentation, asset);
        publication = publishEvaluatedCandidate();
      } else {
        const projector = createSafetyScoreV9ResponseProjector();
        const factOwner = { factSet: compiledFacts };
        compiledFacts = null;
        const projected = evaluateValidatedV9FactSetForPublication(factOwner, policy, (asset, facts) => {
          // Register before counting or projecting: route-scoped diagnostics need
          // this asset's Exit admission, and the trace reads the same union.
          recordInternalExitState(asset, facts);
          registerDocumentationAsset(documentation, policy, asset, facts);
          countDocumentationCard(documentation, asset);
          projector.project(publicProjectionInput(asset));
          publicationFacts.displayByAssetId.delete(asset.assetId);
          publicationFacts.dependencyMetadataByAssetId.delete(asset.assetId);
        });
        publication = publishEvaluatedCandidate(projected, projector);
      }
      if (input.measuredExitExpiry === undefined) break;
      const { acceptedPublication, routes } = input.measuredExitExpiry;
      const expiry = resolveMeasuredExitExpiry(
        routes,
        applySafetyScoreV9GradeHysteresis(publication.candidate, acceptedPublication),
        acceptedPublication,
        Object.fromEntries(internalExitRoutes),
      );
      for (const [assetId, witnesses] of Object.entries(expiry.witnessesByAssetId)) {
        if (!expiryWitnesses.has(assetId)) expiryWitnesses.set(assetId, witnesses);
      }
      const pending = expiry.assetIds.filter((assetId) =>
        !evaluationFailures.has(assetId) && !quarantines.some((quarantine) => quarantine.assetId === assetId));
      if (pending.length === 0) break;
      for (const assetId of pending) {
        evaluationFailures.set(assetId, measuredExitExpiryMessage(expiry.witnessesByAssetId[assetId]!, clockSec).slice(0, 500));
      }
      // Release the superseded candidate before the cohort is recompiled.
      publication = null;
      recompile();
    } catch (error) {
      const failed = error instanceof V9AssetEvaluationError
        ? [[error.assetId, error.message] as const]
        : error instanceof V9PublicCardProjectionError
          ? error.failures.map((failure) => [failure.assetId, error.messageFor(failure.assetId)] as const)
          : null;
      // Every retry adds at least one cohort asset; a failed existing stub
      // cannot be repaired by another quarantine/recompile round.
      if (failed === null || failed.some(([assetId]) =>
        evaluationFailures.has(assetId) || quarantines.some((quarantine) => quarantine.assetId === assetId),
      )) throw error;
      for (const [assetId, message] of failed) evaluationFailures.set(assetId, message);
      recompile();
    }
  }
  const measuredExitExpiry: SafetyScoreV9MeasuredExitExpiryResult = {
    assetIds: [...expiryWitnesses.keys()].sort(compareText),
    witnessesByAssetId: Object.fromEntries([...expiryWitnesses].sort(([left], [right]) => compareText(left, right))),
  };
  const { candidate, candidateIdentity, retained } = publication!;
  const { affectedAssetIds } = publicationFacts;
  extension = null;
  compiledFacts = null;

  function publicProjectionInput(asset: V9EvaluatedAsset): V9PublicCardProjectionInput {
    return {
      trace: asset.trace,
      ...(asset.providerRowExclusions?.length ? { providerRowExclusions: asset.providerRowExclusions } : {}),
      backingFromLiveReserves: publicationFacts.scoreGradeLiveReserveIds.has(asset.assetId),
      ...publicationFacts.dependencyMetadataByAssetId.get(asset.assetId),
      scoreInput: asset.scoreInput,
      access: asset.access,
      dependencyInputs: asset.dependencyInputs,
      policy,
      backing: asset.backing,
      exit: asset.exit,
      control: asset.control,
      display: publicationFacts.displayByAssetId.get(asset.assetId),
      freshness: { exit: exitPillarFreshnessFromDexInput(clockSec, publicationFacts.dexObservedAtSec.get(asset.assetId), dexExitRouteMaxAgeSec) },
      dexObservedAtSec: publicationFacts.dexObservedAtSec.get(asset.assetId) ?? null,
      documentationGapIds: documentation.gapIds,
    };
  }

  function publishEvaluatedCandidate(
    projected?: Readonly<V9ProjectedEvaluatedSet>,
    projector?: V9PublicResponseProjector,
  ) {
    // The published response does not expose replay intermediates. Release each
    // large graph as soon as its compact projection has been captured; replay and
    // verification callers keep the same graphs through `retained`.
    const retained = retainIntermediates ? { extension: extension!, compiledFacts: compiledFacts!, evaluatedSet: evaluatedSet! } : null;
    // Read the evaluated set only inside closures: a property read in this frame
    // parks the graph in an interpreter register that outlives `evaluatedSet = null`.
    const evaluated = (() => {
      const set = projected ?? evaluatedSet!;
      return {
        evaluationBuildDigest: set.evaluationBuildDigest,
        baseInputGenerationId: set.baseInputGenerationId,
        factSetDigest: set.factSetDigest,
        evaluatedSetDigest: set.evaluatedSetDigest,
        scoreResultDigest: set.scoreResultDigest,
        commonModeGroups: set.dependencyPlan.commonModeGroups,
      };
    })();
    const { candidateIdentity, candidateId, publicationGenerationId } = buildV9CandidateIdentity({
      envelope: policy,
      evaluationBuildDigest: evaluated.evaluationBuildDigest,
      compilerFactSchemaDigest,
      producerCapabilityDigest,
      releaseCandidateId: input.releaseCandidateId,
      baseInputGenerationId: evaluated.baseInputGenerationId,
      factSetDigest: evaluated.factSetDigest,
      evaluatedSetDigest: evaluated.evaluatedSetDigest,
      scoreResultDigest: evaluated.scoreResultDigest,
      publishedAtSec: input.publishedAtSec,
    });
    const takePublicResults = () => evaluatedSet!.assets.map(publicProjectionInput);
    const responseArgs = {
      candidateId,
      policyVersion,
      publicationGenerationId,
      publishedAtSec: input.publishedAtSec,
      commonModeGroups: evaluated.commonModeGroups,
      dexMaxAgeSec: dexExitRouteMaxAgeSec,
    };
    const openEvidence = documentation.counter.finish();
    const carriers = buildV9DocumentationCarriers({
      envelope: policy,
      gapIds: documentation.gapIds,
      cards: documentation.cards,
      openEvidence,
    });
    // An empty publication union is omitted, never published as `[]`; the
    // envelope rejects an annotation without the gap set.
    const documentationCauseGaps = carriers.causeGapIds.length === 0
      ? {}
      : { documentationCauseGaps: carriers.causeGapIds };
    const candidate = projector === undefined
      ? buildSafetyScoreV9Response({
        ...responseArgs, openEvidence: carriers.openEvidence, ...documentationCauseGaps,
        results: takePublicResults(),
      })
      : projector.finalize({
        ...responseArgs, openEvidence: carriers.openEvidence, ...documentationCauseGaps,
        resultDigest: evaluated.scoreResultDigest,
      });
    return { candidate, candidateIdentity, retained };
  }

  const verifiedEmptyExitBaselineOptions = buildV9VerifiedEmptyExitBaselineOptions({
    envelope: policy,
    verifiedEmptyExitByAssetId,
    dexObservedAtSec: publicationFacts.dexObservedAtSec,
    internalVerifiedEmptyExitState,
    weakExitState,
  });
  const lenderCollateralBackingScoresByAssetId = Object.fromEntries(
    [...internalLenderBackingScores].sort(([left], [right]) => compareText(left, right)),
  );
  if (retained === null) {
    return {
      candidate,
      compilerFactSchemaDigest,
      producerCapabilityDigest,
      quarantines,
      quarantineAffectedAssetIds: affectedAssetIds,
      bridgeJoinDiagnostics,
      measuredExitExpiry,
      verifiedEmptyExitBaselineOptions,
      lenderCollateralBackingScoresByAssetId,
    };
  }

  return {
    fixedInput: fixedInput!,
    extension: retained.extension,
    compiledFacts: retained.compiledFacts,
    evaluatedSet: retained.evaluatedSet,
    candidate,
    compilerFactSchemaIdentity: compilerIdentity,
    compilerFactSchemaDigest,
    producerCapabilityIdentity: capabilityIdentity,
    producerCapabilityDigest,
    candidateIdentity,
    quarantines,
    quarantineAffectedAssetIds: affectedAssetIds,
    bridgeJoinDiagnostics,
    measuredExitExpiry,
    verifiedEmptyExitBaselineOptions,
    lenderCollateralBackingScoresByAssetId,
  };
}
