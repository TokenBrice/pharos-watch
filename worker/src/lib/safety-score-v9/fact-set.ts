import { createHash } from "node:crypto";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { streamValidatedV9FactSetDigestInput } from "@shared/lib/safety-score-v9/facts";
import { assertV9FinalPublicationEvidenceHash, compileV9FactSetV3, createV9FactSetAssetValidator, createV9PublicationAssetCompactor, createV9PublicationResearchHashRebinder, safeParseV9AssetFactsV3 } from "@shared/lib/safety-score-v9/compile";
import { sha256HexFromUtf8Chunks } from "../hash";
import { toErrorMessage } from "@shared/lib/error-utils";
import {
  createV9FactStatus,
  requiredV9Applicability,
} from "@shared/lib/safety-score-v9/evidence";
import { createV9FactGapV3 } from "@shared/lib/safety-score-v9/reasons";
import { compareText, domainDigest } from "@shared/lib/safety-score-v9/primitives";
import { stableJsonStringifyChunksV1, stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { V9EffectiveDependenciesV3Schema, type V9EffectiveDependenciesV3 } from "@shared/types/safety-score-v9-fact-dependencies";
import type {
  CompiledV9FactSetV3,
  V9AssetFactsV3,
  V9FactSetCoreV3,
  V9BridgeJoinDiagnosticsV1,
  V9EvidenceReferenceV2,
  V9FactGapV3,
} from "@shared/types/safety-score-v9-facts";
import {
  V9WrapperLocalFactsSchema,
  type V9WrapperLocalFacts,
} from "@shared/types/safety-score-v9-wrapper";
import type { SafetyScoreV9CompilerInput } from "./native-input";
import { assertSafetyScoreV9ExactExtensionAssets } from "./fact-set-boundary";
import { hydrateSafetyScoreV9ShockCoverageAsset } from "./extension-shock";
import { safetyScoreV9ChainSupplySourcePayload } from "./supply-attribution";
import type { WorkerStructuredLogEvent } from "../structured-log";
import {
  admitSafetyScoreV9FactSetExtension,
  admitSafetyScoreV9FactSetExtensionHeader,
  admitSafetyScoreV9ExtensionAsset,
  type AssetExtension,
  type SafetyScoreV9FactSetExtensionV2,
} from "./fact-set-schema";
import {
  createAssetBuildContext,
  normalizeCompiledFailureDomains,
  componentResearchEvidence,
  projectResearchOverlayPayload,
  compileRouteFactorStatuses,
  createRuntimeGapVerdict,
  type AssetBuildContext,
} from "./fact-set-context";
import {
  controlIncidentEvidenceKey,
  controlIncidentMatchesScope,
  getSafetyScoreV9ReviewedIncidents,
  projectSafetyScoreV9RealizedHolderLossEvents,
} from "./extension-incidents";
import {
  buildCdpStressCoverage,
  buildCustodyFailureDomains,
  buildDependencies,
  buildImplementation,
  buildMechanismExitFacts,
  buildMechanismReview,
  buildReserves,
  reconcileCollateralDependencyMappings,
} from "./fact-set-backing";
import { buildRoutes, resolveHeldExitCeiling } from "./fact-set-exit";
import {
  buildAccessReview,
  buildControls,
  buildEconomicControlReview,
} from "./fact-set-control";
import {
  assertSafetyScoreV9DirectionalPegAdmission,
  buildPeg,
  buildSupply,
} from "./fact-set-peg-supply";
import { buildWrapperLocalFacts, resolveWrapperForm } from "./fact-set-wrapper";
import { buildLenderBookFact } from "./fact-set-lender-book";
import { economicProviderProjectionGap } from "./extension-supply";
import type { SafetyScoreV9BaselineExtensionSource } from "./extension";
import type { SafetyScoreV9VerifiedEmptyExitWitness } from "./publication-assessment";

export {
  SafetyScoreV9FactSetExtensionV2Schema,
  type SafetyScoreV9FactSetExtensionV2,
} from "./fact-set-schema";
export { computeSafetyScoreV9ReserveExposureKey } from "./fact-set-schema";
export { deriveSafetyScoreV9PegScore } from "./fact-set-peg-supply";

export type V9AssetQuarantineCode =
  | "fact-build-failed"
  | "fact-validation-failed"
  | "evaluation-failed";
export interface V9AssetQuarantine {
  assetId: string;
  code: V9AssetQuarantineCode;
  message: string;
}

function quarantineFailureMessage(error: unknown): string {
  return (
    toErrorMessage(error).trim() ||
    "Safety Score v9 asset fact compilation failed"
  ).slice(0, 500);
}

export interface SafetyScoreV9FactCompilationResult {
  factSet: Readonly<CompiledV9FactSetV3>;
  quarantines: readonly V9AssetQuarantine[];
}

export interface SafetyScoreV9LiveWithheldCompilation {
  extension: Readonly<SafetyScoreV9FactSetExtensionV2>;
  compile(
    fixedInput: Readonly<SafetyScoreV9CompilerInput>,
    extension: SafetyScoreV9FactSetExtensionV2,
    assetId: string,
    evaluationFailures?: ReadonlyMap<string, string>,
    consumeExtensionAssets?: boolean,
  ): Readonly<SafetyScoreV9FactCompilationResult>;
}
const materializedExtensions = new WeakSet<object>();

/**
 * Admit an extension behind the asset-local quarantine boundary. Envelope,
 * registry identity, and asset-id set failures still throw for the cohort; one
 * asset's malformed, future-dated, or unverifiable local overlay becomes a
 * quarantined stub that compiles to producer-failed NR.
 */
export function materializeSafetyScoreV9FactSetExtension(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  extensionValue: unknown,
): Readonly<SafetyScoreV9FactSetExtensionV2> {
  const extension = admitSafetyScoreV9FactSetExtension(extensionValue, (asset) =>
    hydrateSafetyScoreV9ShockCoverageAsset(asset, fixedInput.clockSec),
  );
  materializedExtensions.add(extension);
  return extension;
}

function buildAssetFacts(
  context: AssetBuildContext,
  dependencies: V9EffectiveDependenciesV3,
  reserves: ReturnType<typeof buildReserves>,
): V9AssetFactsV3 {
  const implementation = buildImplementation(context);
  const mechanismRiskReview = buildMechanismReview(context);
  const mechanismExitFacts = buildMechanismExitFacts(context);
  const cdpStressCoverage = buildCdpStressCoverage(context);
  const custodyFailureDomains = buildCustodyFailureDomains(context);
  const supply = buildSupply(context);
  const routes = { ...buildRoutes(context, supply), ...resolveHeldExitCeiling(context) };
  const exitRoutes = routes.exitRoutes.map((route) => compileRouteFactorStatuses(context, route));
  const controls = buildControls(context);
  const incidents = getSafetyScoreV9ReviewedIncidents(context.asset.assetId, context.fixedInput.clockSec);
  const controlIncidentHistory = incidents.flatMap((incident) => {
    if (incident.domain !== "control") return [];
    // Retained extensions may have no separate incident binding. Never
    // substitute the overlay clock or a sibling control's authority evidence.
    const evidenceRefIds = componentResearchEvidence(context, controlIncidentEvidenceKey(incident), () => true);
    return evidenceRefIds.length === 0 ? [] : [{
      incidentId: incident.incidentId,
      controlKeys: controls.controls.filter((control) => controlIncidentMatchesScope(incident, control))
        .map((control) => control.controlKey),
      evidenceRefIds,
    }];
  });
  const economicControlReview = buildEconomicControlReview(context);
  const accessReview = buildAccessReview(context, reserves, dependencies);
  const peg = buildPeg(context);
  const lenderBook = buildLenderBookFact(context);
  const wrapperLocalFacts = buildWrapperLocalFacts(context, { implementation, dependencies });
  const reserveScopeAdmissions = context.asset.reserveScopeAdmissions?.map(row => ({
    ...row, evidenceRefIds: row.admitted ? componentResearchEvidence(context, `reserve-scope:${row.scopeId}`) : [],
  }));
  const compiledAsset: V9AssetFactsV3 = {
    assetId: context.asset.assetId,
    assetIssuerKey: context.asset.assetIssuerKey ?? null,
    archetype: context.asset.archetype,
    ...(context.asset.variantKind == null
      ? {}
      : { variantKind: context.asset.variantKind }),
    evidence: [...context.evidence.values()],
    gaps: [...context.gaps.values()],
    implementation,
    mechanismRiskReview,
    mechanismExitFacts,
    ...(cdpStressCoverage === undefined ? {} : { cdpStressCoverage }),
    ...(lenderBook === undefined ? {} : { lenderBook }),
    dependencies,
    ...reserves,
    ...(custodyFailureDomains === undefined ? {} : { custodyFailureDomains }),
    ...(reserveScopeAdmissions === undefined ? {} : { reserveScopeAdmissions }),
    ...routes,
    exitRoutes,
    ...controls,
    ...(controlIncidentHistory.length ? { controlIncidentHistory } : {}),
    ...(context.asset.issuanceFacts === undefined ? {} : { issuanceFacts: context.asset.issuanceFacts }),
    economicControlReview,
    accessReview,
    peg,
    supply,
    wrapperLocalFacts,
    realizedHolderLossEvents: projectSafetyScoreV9RealizedHolderLossEvents(incidents, context.fixedInput.clockSec),
    ...(context.causeResolutionDiagnostics.length === 0 ? {} : {
      causeResolutionDiagnostics: context.causeResolutionDiagnostics,
    }),
  };
  // Normalize once at the producer boundary so every score-bearing pillar,
  // including nested mechanism reviews, shares the same chain identity.
  return normalizeCompiledFailureDomains(compiledAsset);
}

/** Compile an in-date reading apart from the published one. One that cannot compile quarantines the coin: its ceiling is unknown. */
function compileInDateBacking(
  context: AssetBuildContext, inDateBacking: NonNullable<AssetBuildContext["asset"]["inDateBackings"]>[number],
): NonNullable<V9AssetFactsV3["inDateBackings"]>[number] {
  const {
    inDateBackings: _readings, expiredReviewedReserveComposition: _expired, mechanismReviewGapDisposition: _disposition,
    mechanismReviewedUnavailable: _unavailable, reserveBoundFacts: _bounds, ...asset
  } = context.asset;
  const inDate = createAssetBuildContext(
    context.fixedInput, context.extension, { ...asset, ...inDateBacking }, context.researchPayloadSha256,
  );
  const compiled = V9EffectiveDependenciesV3Schema.parse(buildDependencies(inDate));
  const reserves = buildReserves(inDate);
  const dependencies = V9EffectiveDependenciesV3Schema.parse(
    reconcileCollateralDependencyMappings(inDate, compiled, reserves.reserveExposures),
  );
  const mechanismRiskReview = buildMechanismReview(inDate);
  return normalizeCompiledFailureDomains({
    archetype: inDateBacking.archetype, mechanismRiskReview, dependencies, ...reserves, gaps: [...inDate.gaps.values()],
  });
}

function dependencySupport(
  context: AssetBuildContext,
  dependencies: V9EffectiveDependenciesV3,
): {
  evidence: V9EvidenceReferenceV2[];
  gaps: V9FactGapV3[];
} {
  const gapIds = new Set(dependencies.status.gapIds);
  const gaps = [...gapIds].map((gapId) => {
    const gap = context.gaps.get(gapId);
    if (!gap) {
      throw new Error(
        `Safety Score v9 dependency gap ${gapId} is missing for ${context.asset.assetId}`,
      );
    }
    return gap;
  });
  const evidenceIds = new Set([
    ...dependencies.status.evidenceRefIds,
    ...dependencies.edges.flatMap((edge) => edge.evidenceRefIds),
    ...gaps.flatMap((gap) => gap.evidenceRefIds),
  ]);
  const evidence = [...evidenceIds].map((evidenceId) => {
    const reference = context.evidence.get(evidenceId);
    if (!reference) {
      throw new Error(
        `Safety Score v9 dependency evidence ${evidenceId} is missing for ${context.asset.assetId}`,
      );
    }
    return reference;
  });
  return { evidence, gaps };
}

function quarantinedWrapperLocalFacts(
  asset: AssetExtension,
  dependencies: V9EffectiveDependenciesV3,
  unavailableStatus: V9AssetFactsV3["reserveStatus"],
): V9WrapperLocalFacts {
  const wrapperApplicable =
    asset.variantKind === "pure-wrapper" ||
    asset.variantKind === "savings-passthrough" ||
    asset.variantKind === "senior-tranche" ||
    asset.variantKind === "strategy-vault" ||
    asset.variantKind === "risk-absorption" ||
    asset.variantKind === "bond-maturity" ||
    dependencies.edges.some(
      (edge) =>
        edge.pathKind === "serial-dependency" &&
        edge.dependencyType === "wrapper",
    );
  if (!wrapperApplicable) {
    return {
      schemaVersion: 1,
      applicability: "not-wrapper",
      evidenceRefIds: [],
    };
  }
  return V9WrapperLocalFactsSchema.parse({
    schemaVersion: 1,
    applicability: "wrapper",
    form: resolveWrapperForm(asset, dependencies) ?? "strategy-vault",
    formDisposition: "producer-failed",
    formSignals: ["asset-compilation-unavailable"],
    formEvidenceRefIds: [],
    formStatus: unavailableStatus,
  });
}

function buildQuarantinedAssetFacts(
  context: AssetBuildContext,
  dependencies: V9EffectiveDependenciesV3,
  quarantine: V9AssetQuarantine,
): V9AssetFactsV3 {
  const support = dependencySupport(context, dependencies);
  const gapId = `${context.asset.assetId}:gap:asset-compilation`;
  const runtime = createRuntimeGapVerdict({
    assetId: context.asset.assetId,
    scope: { pillar: "backing", componentKey: "asset-compilation", factorKey: null, routeKey: null,
      exposureId: null, requiredDatum: "compiledAssetFacts" },
    sourceId: "safety-score-v9-compiler", sourceGenerationId: context.fixedInput.baseInputGenerationId,
    observedAtSec: context.fixedInput.clockSec, asOfSec: context.fixedInput.clockSec,
    producerState: "producer-failed", rejectionCode: quarantine.code, reason: quarantine.message,
    contentSha256: context.researchPayloadSha256,
  });
  const quarantineGap = createV9FactGapV3({
    gapId,
    reasonCode: "missing-pillar-evidence",
    ownerDomain: "evidence",
    policyRuleId: "v9.asset.compilation",
    observationState: "missing",
    responsibility: "producer-failed",
    causeScope: runtime.verdict.scope,
    causeProof: runtime.verdict.proof,
    path: {
      kind: "local-component",
      componentKey: "asset-compilation",
    },
    message:
      "Current score-bearing facts for this asset could not be compiled.",
    evidenceRefIds: [runtime.evidence.evidenceId],
  });
  const unavailableStatus = () =>
    createV9FactStatus({
      applicability: requiredV9Applicability("v9.asset.compilation"),
      observationState: "missing",
      evidenceRefIds: [runtime.evidence.evidenceId],
      gapIds: [gapId],
    });
  const reference = context.asset.pegReference;
  const parsed = safeParseV9AssetFactsV3({
    assetId: context.asset.assetId,
    assetIssuerKey: context.asset.assetIssuerKey ?? null,
    archetype: context.asset.archetype,
    ...(context.asset.variantKind == null
      ? {}
      : { variantKind: context.asset.variantKind }),
    evidence: [...support.evidence, runtime.evidence],
    gaps: [...support.gaps, quarantineGap],
    implementation: {
      status: unavailableStatus(),
      launchedAtSec: null,
    },
    mechanismRiskReview: {
      status: unavailableStatus(),
      review: null,
    },
    mechanismExitFacts: [],
    dependencies,
    reserveStatus: unavailableStatus(),
    reserveExposures: [],
    reserveResiduals: [],
    exitStatus: unavailableStatus(),
    exitRoutes: [],
    controlStatus: unavailableStatus(),
    controls: [],
    economicControlReview: {
      mint: {
        status: unavailableStatus(),
        factorStatuses: { reconciliation: unavailableStatus(), supervision: unavailableStatus(), upgrade: unavailableStatus() },
        controlKey: null,
        reconciliation: "unknown",
        supervision: "unknown",
        upgrade: { state: "unknown", controlKey: null },
      },
      oracle: {
        status: unavailableStatus(),
        factorStatuses: { tier: unavailableStatus() },
        tier: null,
        branches: [],
      },
      bridge: {
        status: unavailableStatus(),
        factorStatuses: { tier: unavailableStatus() },
        routes: [],
      },
    },
    accessReview: {
      transfer: {
        status: unavailableStatus(),
        posture: null,
      },
      freeze: {
        status: unavailableStatus(),
        reviews: [],
      },
    },
    peg: {
      status: unavailableStatus(),
      pegKey: reference
        ? `peg:${reference.referenceKind}:${reference.referenceKey}`
        : `peg:unresolved:${context.asset.assetId}`,
      sourceGenerationId: context.extension.sources.peg.generationId,
      referenceKind: reference?.referenceKind ?? "other",
      referenceKey:
        reference?.referenceKey ?? `unresolved:${context.asset.assetId}`,
      methodologyVersion: context.fixedInput.methodologyVersion,
      pegScore: null,
      currentDeviationBps: null,
      activeDepeg: null,
      activeDepegBps: null,
      trackingSpanDays: null,
      failureDomains: reference?.failureDomains ?? [],
    },
    supply: {
      status: unavailableStatus(),
      sourceGenerationId:
        context.extension.sources.chainSupply.generationId,
      sourceKind: "usd-denominated-circulating",
      circulatingUnits: null,
      referencePriceUsd: null,
      circulatingUsd: null,
      chainDistribution: null,
      selectedBridgeRoutes: [],
      selectedRouteSupplyShare: null,
      unknownRouteSupplyShare: null,
      unreviewedRouteSupplyShare: null,
      failureDomains: [],
    },
    wrapperLocalFacts: quarantinedWrapperLocalFacts(
      context.asset,
      dependencies,
      unavailableStatus(),
    ),
  });
  if (!parsed.success) throw parsed.error;
  return parsed.data;
}

export type V9QuarantineLogger = (event: WorkerStructuredLogEvent) => void;

type V9AssetQuarantineStage = "extension-admission" | "fact-build" | "fact-validation" | "evaluation";

/**
 * Conservative producer-failed outcome for one asset. Dependencies already
 * compiled on the failing path are reused; otherwise the reviewed overlay is
 * compiled so dependents keep resolving their edges, and an overlay that cannot
 * compile falls back to the unreviewed (edge-free) dependency set.
 */
function quarantinedAssetOutcome(
  context: AssetBuildContext,
  compiledDependencies: V9EffectiveDependenciesV3 | null,
  quarantine: V9AssetQuarantine,
  stage: V9AssetQuarantineStage,
  logQuarantine?: V9QuarantineLogger,
): { facts: V9AssetFactsV3; quarantine: V9AssetQuarantine } {
  let quarantineContext = context;
  let dependencies = compiledDependencies;
  if (dependencies === null) {
    try {
      dependencies = V9EffectiveDependenciesV3Schema.parse(buildDependencies(context));
    } catch {
      quarantineContext = createAssetBuildContext(
        context.fixedInput,
        context.extension,
        { ...context.asset, dependencies: null },
        context.researchPayloadSha256,
      );
      dependencies = V9EffectiveDependenciesV3Schema.parse(buildDependencies(quarantineContext));
    }
  }
  logQuarantine?.({
    scope: "lib",
    level: "warn",
    event: "safety_score_v9_asset_quarantined",
    message: `Safety Score v9 asset ${quarantine.assetId} quarantined during ${stage}: ${quarantine.message}`,
    metadata: { assetId: quarantine.assetId, stage, code: quarantine.code, message: quarantine.message },
  });
  return {
    facts: buildQuarantinedAssetFacts(quarantineContext, dependencies, quarantine),
    quarantine,
  };
}

function evaluationQuarantineOutcome(
  fixedInput: SafetyScoreV9CompilerInput,
  extension: SafetyScoreV9FactSetExtensionV2,
  asset: AssetExtension,
  researchPayloadSha256: string,
  message: string,
  logQuarantine?: V9QuarantineLogger,
): { facts: V9AssetFactsV3; quarantine: V9AssetQuarantine } {
  return quarantinedAssetOutcome(
    createAssetBuildContext(fixedInput, extension, asset, researchPayloadSha256),
    null,
    { assetId: asset.assetId, code: "evaluation-failed", message: message.slice(0, 500) },
    "evaluation",
    logQuarantine,
  );
}

interface CompilationEvidence {
  logQuarantine?: V9QuarantineLogger;
  verifiedEmptyExitByAssetId?: Readonly<Record<string, SafetyScoreV9VerifiedEmptyExitWitness>>;
  metaById?: SafetyScoreV9BaselineExtensionSource["metaById"];
}

function compileAssetOutcome(
  fixedInput: SafetyScoreV9CompilerInput,
  extension: SafetyScoreV9FactSetExtensionV2,
  asset: AssetExtension,
  researchPayloadSha256: string,
  { verifiedEmptyExitByAssetId, logQuarantine, metaById = ACTIVE_META_BY_ID }: CompilationEvidence,
): {
  facts: V9AssetFactsV3;
  quarantine: V9AssetQuarantine | null;
} {
  const context = createAssetBuildContext(
    fixedInput,
    extension,
    asset,
    researchPayloadSha256,
    verifiedEmptyExitByAssetId,
  );
  const admission = asset.admissionQuarantine;
  if (admission !== undefined) {
    return quarantinedAssetOutcome(
      context,
      null,
      {
        assetId: asset.assetId,
        code: admission.code,
        message: quarantineFailureMessage(`${admission.path}: ${admission.message}`),
      },
      "extension-admission",
      logQuarantine,
    );
  }
  // Reserves failures quarantine with the pre-reconciliation dependency set;
  // later failures with the reconciled set, matching what each stage compiled.
  let dependencies: V9EffectiveDependenciesV3 | null = null;
  let facts: V9AssetFactsV3;
  try {
    dependencies = V9EffectiveDependenciesV3Schema.parse(buildDependencies(context));
    const reserves = buildReserves(context);
    dependencies = V9EffectiveDependenciesV3Schema.parse(
      reconcileCollateralDependencyMappings(
        context,
        dependencies,
        reserves.reserveExposures,
      ),
    );
    facts = buildAssetFacts(context, dependencies, reserves);
    const gap = economicProviderProjectionGap(fixedInput, facts, metaById.get(asset.assetId));
    if (gap) throw new Error(`economic-partition-missing: ${gap}`);
    if (asset.inDateBackings) {
      facts = { ...facts, inDateBackings: asset.inDateBackings.map((reading) => compileInDateBacking(context, reading)) };
    }
  } catch (error) {
    return quarantinedAssetOutcome(
      context,
      dependencies,
      { assetId: asset.assetId, code: "fact-build-failed", message: quarantineFailureMessage(error) },
      "fact-build",
      logQuarantine,
    );
  }
  const parsed = safeParseV9AssetFactsV3(facts);
  if (!parsed.success) {
    return quarantinedAssetOutcome(
      context,
      dependencies,
      { assetId: asset.assetId, code: "fact-validation-failed", message: quarantineFailureMessage(parsed.error) },
      "fact-validation",
      logQuarantine,
    );
  }
  return { facts: parsed.data, quarantine: null };
}

export function compileSafetyScoreV9FactSetWithIsolationFromValidatedExtension(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  extension: SafetyScoreV9FactSetExtensionV2,
  evaluationFailures: ReadonlyMap<string, string> = new Map(),
  consumeExtensionAssets = false,
  evidence: CompilationEvidence = {},
): Readonly<SafetyScoreV9FactCompilationResult> {
  return compileSafetyScoreV9FactSetWithIsolation(
    fixedInput,
    extension,
    evaluationFailures,
    consumeExtensionAssets,
    undefined,
    undefined,
    evidence,
  );
}

interface StreamedExtensionIdentity {
  researchPayloadSha256: string;
  shockCoveragePayloadSha256: string;
  shockCoverageObservedAtSec: number;
  shockCoverageCount: number;
}

interface StreamedExtensionCompilation {
  assets(): IterableIterator<AssetExtension>;
  finalize(): StreamedExtensionIdentity;
}
const PENDING_RESEARCH_PAYLOAD_SHA256 = "0".repeat(64);

function prepareStreamedExtension(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  source: SafetyScoreV9BaselineExtensionSource,
) {
  const { assets: _assets, ...header } = source.extension;
  const extension = { ...admitSafetyScoreV9FactSetExtensionHeader(header), assets: [] };
  materializedExtensions.add(extension);
  const bridgeJoinDiagnostics: Array<V9BridgeJoinDiagnosticsV1 & { assetId: string }> = [];
  const researchHash = createHash("sha256").update('{"domain":"safety-score-v9.research-overlay.v1","payload":[');
  const shockHash = createHash("sha256").update('{"domain":"safety-score-v9.cdp-shock-coverage-source.v1","payload":[');
  let shockCoverageCount = 0;
  let shockCoverageObservedAtSec = 0;
  let complete = false;
  function* assets(): IterableIterator<AssetExtension> {
    const ids: { assetId: string }[] = [];
    for (const asset of source.assets()) {
      const admitted = admitSafetyScoreV9ExtensionAsset(asset, extension.compiledAtSec, undefined,
        (value) => hydrateSafetyScoreV9ShockCoverageAsset(value, fixedInput.clockSec));
      if (ids.length > 0) researchHash.update(",");
      researchHash.update(stableJsonStringifyV1(projectResearchOverlayPayload(admitted)));
      ids.push({ assetId: admitted.assetId });
      const diagnostics = admitted.economicControlReview?.bridge.diagnostics;
      if (diagnostics !== undefined) bridgeJoinDiagnostics.push({ assetId: asset.assetId, ...diagnostics });
      if (admitted.cdpStressCoverage !== undefined) {
        if (shockCoverageCount++ > 0) shockHash.update(",");
        shockHash.update(stableJsonStringifyV1({ assetId: admitted.assetId, cdpStressCoverage: admitted.cdpStressCoverage }));
        shockCoverageObservedAtSec = Math.max(shockCoverageObservedAtSec, admitted.cdpStressCoverage.source?.block.timestampUnix ?? 0);
      }
      yield admitted;
    }
    if (ids.length === 0) throw new Error("Safety Score v9 extension requires at least one asset");
    assertSafetyScoreV9ExactExtensionAssets(fixedInput, { assets: ids });
    complete = true;
  }
  const stream: StreamedExtensionCompilation = {
    assets,
    finalize() {
      if (!complete) throw new Error("Safety Score v9 extension stream is incomplete");
      return { researchPayloadSha256: researchHash.update("]}").digest("hex"),
        shockCoveragePayloadSha256: shockHash.update("]}").digest("hex"), shockCoverageObservedAtSec, shockCoverageCount };
    },
  };
  return { extension, stream, bridgeJoinDiagnostics };
}

export function compileSafetyScoreV9FactSetFromExtensionSource(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  source: SafetyScoreV9BaselineExtensionSource,
  evaluationFailures: ReadonlyMap<string, string> = new Map(),
  verifiedEmptyExitByAssetId?: Readonly<Record<string, SafetyScoreV9VerifiedEmptyExitWitness>>,
  logQuarantine?: V9QuarantineLogger,
) {
  const { extension, stream, bridgeJoinDiagnostics } = prepareStreamedExtension(fixedInput, source);
  const compilation = compileSafetyScoreV9FactSetWithIsolation(
    fixedInput, extension, evaluationFailures, true, undefined, stream, { verifiedEmptyExitByAssetId, logQuarantine, metaById: source.metaById },
  );
  return { ...compilation, bridgeJoinDiagnostics: bridgeJoinDiagnostics.sort((left, right) => compareText(left.assetId, right.assetId)) };
}

function assertCompilationCohortIdentity(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  extension: Pick<SafetyScoreV9FactSetExtensionV2, "registryFingerprint">,
): void {
  if (
    fixedInput.captureKind !== "native-v9-inputs" &&
    fixedInput.captureKind !== "exact-publication-inputs"
  ) {
    throw new Error("Safety Score v9 fact compilation requires exact publication inputs");
  }
  if (extension.registryFingerprint !== fixedInput.registryFingerprint) {
    throw new Error(
      `Safety Score v9 extension registry fingerprint ${extension.registryFingerprint} does not match fixed input ${fixedInput.registryFingerprint}`,
    );
  }
  // One admission for the whole cohort: a capture bound to a different premium
  // weight mixes two discount rates no per-asset quarantine could isolate.
  assertSafetyScoreV9DirectionalPegAdmission(fixedInput.safetyScoreV9DirectionalPeg);
}

function assertCompilationInput(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  extension: SafetyScoreV9FactSetExtensionV2,
): void {
  if (!materializedExtensions.has(extension)) {
    throw new Error("Trusted Safety Score v9 compilation requires an in-process materialized extension");
  }
  assertCompilationCohortIdentity(fixedInput, extension);
}

function compileSafetyScoreV9FactSetWithIsolation(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  extension: SafetyScoreV9FactSetExtensionV2,
  evaluationFailures: ReadonlyMap<string, string>,
  consumeExtensionAssets: boolean,
  reuseAsset?: (asset: AssetExtension, researchPayloadSha256: string) => V9AssetFactsV3 | undefined,
  streamed?: StreamedExtensionCompilation,
  evidence: CompilationEvidence = {},
): Readonly<SafetyScoreV9FactCompilationResult> {
  assertCompilationInput(fixedInput, extension);
  if (streamed === undefined) assertSafetyScoreV9ExactExtensionAssets(fixedInput, extension);
  // Keep the digest-only projection out of this frame while facts accumulate.
  let researchPayloadSha256 = streamed === undefined ? (() => sha256HexFromUtf8Chunks(stableJsonStringifyChunksV1({
    domain: "safety-score-v9.research-overlay.v1",
    payload: projectResearchOverlayPayload(extension.assets),
  })))() : PENDING_RESEARCH_PAYLOAD_SHA256;
  const shockCoveragePayload = extension.assets.flatMap((asset) =>
    asset.cdpStressCoverage === undefined
      ? []
      : [{ assetId: asset.assetId, cdpStressCoverage: asset.cdpStressCoverage }],
  );
  // This is the only cross-asset extension read needed by asset compilation.
  if (consumeExtensionAssets) materializedExtensions.delete(extension);
  const outcomes = new Array<{ facts: V9AssetFactsV3; quarantine: V9AssetQuarantine | null }>(fixedInput.activeAssetIds.length);
  const compactAsset = consumeExtensionAssets ? createV9PublicationAssetCompactor() : null;
  let index = 0;
  for (const asset of streamed?.assets() ?? extension.assets) {
    const evaluationFailure = evaluationFailures.get(asset.assetId);
    const reused = evaluationFailure === undefined ? reuseAsset?.(asset, researchPayloadSha256) : undefined;
    outcomes[index] = reused !== undefined ? { facts: reused, quarantine: null }
      : evaluationFailure === undefined
        ? compileAssetOutcome(fixedInput, extension, asset, researchPayloadSha256, evidence)
        : evaluationQuarantineOutcome(fixedInput, extension, asset, researchPayloadSha256, evaluationFailure, evidence.logQuarantine);
    if (compactAsset !== null) outcomes[index]!.facts = compactAsset(outcomes[index]!.facts);
    // The materializer owns this array; assets themselves remain immutable.
    // Leave indices stable until the loop ends, without copying the remaining cohort.
    if (consumeExtensionAssets) delete extension.assets[index];
    index++;
  }
  if (consumeExtensionAssets) extension.assets.length = 0;
  const finalized = streamed?.finalize();
  if (finalized !== undefined) {
    // No pending hash reaches cohort admission, digesting or evaluation.
    researchPayloadSha256 = finalized.researchPayloadSha256;
    const rebind = createV9PublicationResearchHashRebinder(PENDING_RESEARCH_PAYLOAD_SHA256, researchPayloadSha256);
    for (const outcome of outcomes) outcome.facts = rebind(outcome.facts);
  }
  const shockCoveragePayloadSha256 = finalized?.shockCoveragePayloadSha256 ?? domainDigest("safety-score-v9.cdp-shock-coverage-source.v1", shockCoveragePayload);
  const shockCoverageObservedAtSec = finalized?.shockCoverageObservedAtSec ?? shockCoveragePayload.reduce(
    (latest, entry) => Math.max(latest, entry.cdpStressCoverage.source?.block.timestampUnix ?? 0), 0,
  );
  const factSet = compileV9FactSetV3({
    ...factSetHeader(fixedInput, extension, {
      researchPayloadSha256, shockCoveragePayloadSha256, shockCoverageObservedAtSec,
      shockCoverageCount: finalized?.shockCoverageCount ?? shockCoveragePayload.length,
    }),
    assets: outcomes.map((outcome) => outcome.facts),
  }, sha256HexFromUtf8Chunks);
  const quarantines = outcomes
    .flatMap((outcome) =>
      outcome.quarantine === null ? [] : [outcome.quarantine],
    )
    .sort((left, right) => compareText(left.assetId, right.assetId));
  return Object.freeze({
    factSet,
    quarantines: Object.freeze(
      quarantines.map((quarantine) => Object.freeze(quarantine)),
    ),
  });
}

type V9FactSetHeader = Omit<V9FactSetCoreV3, "assets">;

function factSetHeader(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  extension: SafetyScoreV9FactSetExtensionV2,
  { researchPayloadSha256, shockCoveragePayloadSha256, shockCoverageObservedAtSec, shockCoverageCount }: StreamedExtensionIdentity,
): V9FactSetHeader {
  return {
    schemaVersion: 4,
    baseInputGenerationId: fixedInput.baseInputGenerationId,
    asOfSec: fixedInput.clockSec,
    compiledAtSec: extension.compiledAtSec,
    sourceFingerprints: {
      registry: {
        generationId: fixedInput.registryRevision,
        payloadSha256: fixedInput.registryFingerprint,
        observedAtSec: extension.sources.registryObservedAtSec,
      },
      dex: {
        generationId: fixedInput.dexGenerationId,
        payloadSha256: fixedInput.dexPayloadFingerprint,
        observedAtSec: fixedInput.inputFreshness.dexLiquidity.updatedAt!,
      },
      redemption: {
        generationId: fixedInput.redemptionGenerationId,
        payloadSha256: fixedInput.redemptionPayloadFingerprint,
        observedAtSec: fixedInput.inputFreshness.redemptionBackstops.updatedAt,
      },
      liveReserves: {
        generationId: extension.sources.liveReserves.generationId,
        payloadSha256: domainDigest("safety-score-v9.live-reserves.v1", {
          reserves: fixedInput.liveReserveMap,
          provenance: fixedInput.liveReserveProvenanceMap,
        }),
        observedAtSec: extension.sources.liveReserves.observedAtSec,
      },
      chainSupply: {
        generationId: extension.sources.chainSupply.generationId,
        payloadSha256: domainDigest(
          "safety-score-v9.chain-supply.v1",
          safetyScoreV9ChainSupplySourcePayload(fixedInput),
        ),
        observedAtSec: extension.sources.chainSupply.observedAtSec,
      },
      peg: {
        generationId: extension.sources.peg.generationId,
        payloadSha256: domainDigest("safety-score-v9.peg.v1", {
          pegDataById: fixedInput.pegDataById,
          navPriceById: fixedInput.navPriceById ?? {},
          ...(fixedInput.exitOutputPriceById ? { exitOutputPriceById: fixedInput.exitOutputPriceById } : {}),
          activeDepegPeakBpsById: fixedInput.activeDepegPeakBpsById,
          ...(fixedInput.safetyScoreV9DirectionalPeg
            ? { safetyScoreV9DirectionalPeg: fixedInput.safetyScoreV9DirectionalPeg }
            : {}),
        }),
        observedAtSec: extension.sources.peg.observedAtSec,
      },
      researchOverlays: {
        generationId: extension.sources.researchOverlays.generationId,
        payloadSha256: researchPayloadSha256,
        observedAtSec: extension.sources.researchOverlays.observedAtSec,
      },
      ...(shockCoverageCount === 0
        ? {}
        : {
            shockCoverage: {
              generationId: `cdp-shock-coverage:v1:${shockCoveragePayloadSha256}`,
              payloadSha256: shockCoveragePayloadSha256,
              observedAtSec: shockCoverageObservedAtSec,
            },
          }),
    },
    activeAssetIds: fixedInput.activeAssetIds,
  };
}

export function* compileSafetyScoreV9AssetSlice(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  source: SafetyScoreV9BaselineExtensionSource,
  factHeader: V9FactSetHeader,
  assetIds: readonly string[],
  evaluationFailures: ReadonlyMap<string, string>,
  verifiedEmptyExitByAssetId?: Readonly<Record<string, SafetyScoreV9VerifiedEmptyExitWitness>>,
  logQuarantine?: V9QuarantineLogger,
) {
  const { assets: _assets, ...extensionHeader } = source.extension;
  const extension = { ...admitSafetyScoreV9FactSetExtensionHeader(extensionHeader), assets: [] };
  assertCompilationCohortIdentity(fixedInput, extension);
  const { validateAsset } = createV9FactSetAssetValidator(factHeader);
  const researchHash = factHeader.sourceFingerprints.researchOverlays.payloadSha256;
  const evidence = { verifiedEmptyExitByAssetId, logQuarantine, metaById: source.metaById };
  let index = 0;
  for (const rawAsset of source.assets(assetIds)) {
    if (rawAsset.assetId !== assetIds[index++]) throw new Error("V9 asset slice does not match its planned IDs");
    const asset = admitSafetyScoreV9ExtensionAsset(rawAsset, extension.compiledAtSec, undefined,
      (value) => hydrateSafetyScoreV9ShockCoverageAsset(value, fixedInput.clockSec));
    const failure = evaluationFailures.get(asset.assetId);
    const outcome = failure === undefined
      ? compileAssetOutcome(fixedInput, extension, asset, researchHash, evidence)
      : evaluationQuarantineOutcome(fixedInput, extension, asset, researchHash, failure, logQuarantine);
    validateAsset(outcome.facts);
    for (const evidence of outcome.facts.evidence) assertV9FinalPublicationEvidenceHash(evidence.contentSha256);
    yield outcome;
  }
  if (index !== assetIds.length) throw new Error("V9 asset slice is incomplete");
}

export function planSafetyScoreV9FactSet(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  source: SafetyScoreV9BaselineExtensionSource,
  evaluationFailures: ReadonlyMap<string, string>,
  verifiedEmptyExitByAssetId: Readonly<Record<string, SafetyScoreV9VerifiedEmptyExitWitness>> | undefined,
  visitAsset: (asset: V9AssetFactsV3) => void,
  logQuarantine?: V9QuarantineLogger,
) {
  const { extension, stream, bridgeJoinDiagnostics } = prepareStreamedExtension(fixedInput, source);
  assertCompilationInput(fixedInput, extension);
  // Finalize cohort provenance before emitting any canonical facts that refer to it.
  for (const _asset of stream.assets()) { /* Stream the overlay identities. */ }
  const { header } = createV9FactSetAssetValidator(factSetHeader(fixedInput, extension, stream.finalize()));
  const quarantines: V9AssetQuarantine[] = [];
  function* assets() {
    for (const { facts, quarantine } of compileSafetyScoreV9AssetSlice(
      fixedInput, source, header, header.activeAssetIds, evaluationFailures, verifiedEmptyExitByAssetId, logQuarantine,
    )) {
      visitAsset(facts);
      if (quarantine !== null) quarantines.push(quarantine);
      yield facts;
    }
  }
  const v9FactSetDigest = sha256HexFromUtf8Chunks(streamValidatedV9FactSetDigestInput(header, assets()));
  return { factSet: { ...header, v9FactSetDigest }, quarantines, bridgeJoinDiagnostics };
}

/**
 * Replay-only compilation reuse for isolated live-reserve-withheld scenarios.
 * The caller must retain this admitted extension when replacing the target.
 * Every other input/overlay is checked against the source; the full fact set is
 * still admitted, hashed and evaluated for every scenario. Production does not
 * create this context and keeps the ordinary compiler unchanged.
 */
export function createSafetyScoreV9LiveWithheldCompilation(
  sourceInput: Readonly<SafetyScoreV9CompilerInput>,
  extensionValue: unknown,
  metaById?: SafetyScoreV9BaselineExtensionSource["metaById"],
  logQuarantine?: V9QuarantineLogger,
): SafetyScoreV9LiveWithheldCompilation {
  const extension = materializeSafetyScoreV9FactSetExtension(sourceInput, extensionValue);
  const commonInput = (input: Readonly<SafetyScoreV9CompilerInput>) => {
    const {
      baseInputGenerationId: _generation, liveReserveMap: _reserves,
      liveReserveProvenanceMap: _provenance, liveToFallbackCoins: _fallback, ...common
    } = input;
    return stableJsonStringifyV1(common);
  };
  const sourceCommonInput = commonInput(sourceInput);
  const sourceEnvelope = stableJsonStringifyV1({ ...extension, assets: [] });
  const sourceAssets = new Map(extension.assets.map(asset => [asset.assetId, asset]));
  let baseline: Readonly<SafetyScoreV9FactCompilationResult> | undefined;
  let baselineAssets: ReadonlyMap<string, V9AssetFactsV3> | undefined;
  const without = <T>(map: Readonly<Record<string, T>>, assetId: string) =>
    Object.fromEntries(Object.entries(map).filter(([id]) => id !== assetId));
  const graphIndependentOverlay = (asset: AssetExtension) => {
    const graph = asset.accessReview?.freeze.claimGraph;
    return graph === undefined ? asset : {
      ...asset,
      accessReview: {
        ...asset.accessReview,
        freeze: { ...asset.accessReview!.freeze, claimGraph: { ...graph, generationId: sourceInput.baseInputGenerationId } },
      },
    };
  };
  return {
    extension,
    compile(
      fixedInput: Readonly<SafetyScoreV9CompilerInput>,
      scenarioExtension: SafetyScoreV9FactSetExtensionV2,
      assetId: string,
      evaluationFailures: ReadonlyMap<string, string> = new Map(),
      consumeExtensionAssets = false,
    ): Readonly<SafetyScoreV9FactCompilationResult> {
      if (!sourceAssets.has(assetId) ||
          !sourceInput.liveReserveMap[assetId]?.length ||
          fixedInput.liveReserveMap[assetId] !== undefined ||
          fixedInput.liveReserveProvenanceMap[assetId] !== undefined ||
          commonInput(fixedInput) !== sourceCommonInput ||
          stableJsonStringifyV1(fixedInput.liveReserveMap) !== stableJsonStringifyV1(without(sourceInput.liveReserveMap, assetId)) ||
          stableJsonStringifyV1(fixedInput.liveReserveProvenanceMap) !== stableJsonStringifyV1(without(sourceInput.liveReserveProvenanceMap, assetId)) ||
          stableJsonStringifyV1([...fixedInput.liveToFallbackCoins].sort(compareText)) !==
            stableJsonStringifyV1([...new Set([...sourceInput.liveToFallbackCoins, assetId])].sort(compareText)) ||
          stableJsonStringifyV1({ ...scenarioExtension, assets: [] }) !== sourceEnvelope) {
        throw new Error("Live-withheld compilation reuse requires exactly one withheld reserve producer");
      }
      assertSafetyScoreV9ExactExtensionAssets(fixedInput, scenarioExtension);
      for (const asset of scenarioExtension.assets) {
        if (asset.assetId === assetId) continue;
        const original = sourceAssets.get(asset.assetId)!;
        if (asset !== original &&
            stableJsonStringifyV1(graphIndependentOverlay(asset)) !== stableJsonStringifyV1(original)) {
          throw new Error(`Live-withheld compilation reuse changed the retained overlay for ${asset.assetId}`);
        }
      }
      baseline ??= compileSafetyScoreV9FactSetWithIsolationFromValidatedExtension(
        sourceInput, extension, undefined, false, { metaById, logQuarantine },
      );
      baselineAssets ??= new Map(baseline.factSet.assets.map(asset => [asset.assetId, asset]));
      // Parent deployment identities are the compiler's only cross-asset overlay
      // read. A rebuilt target changing that context requires ordinary compilation.
      const target = scenarioExtension.assets.find(asset => asset.assetId === assetId)!;
      const parentIdentityUnchanged = stableJsonStringifyV1(target.allocationScopeIdentityReview?.registeredDeploymentKeys ?? []) ===
        stableJsonStringifyV1(sourceAssets.get(assetId)!.allocationScopeIdentityReview?.registeredDeploymentKeys ?? []);
      const quarantined = new Set(baseline.quarantines.map(row => row.assetId));
      return compileSafetyScoreV9FactSetWithIsolation(
        fixedInput, scenarioExtension, evaluationFailures, consumeExtensionAssets,
        (asset, researchPayloadSha256) => {
          if (!parentIdentityUnchanged || asset.assetId === assetId || quarantined.has(asset.assetId)) return undefined;
          const facts = baselineAssets!.get(asset.assetId)!;
          const graph = facts.accessReview.freeze.claimGraph;
          // Only these envelope identities change for an untouched asset. Do not
          // carry its old cohort research hash or admitted graph generation.
          return {
            ...facts,
            evidence: facts.evidence.map(reference => reference.sourceId === "safety-score-v9-research-overlay"
              ? { ...reference, contentSha256: researchPayloadSha256 }
              : reference),
            ...(graph === undefined ? {} : {
              accessReview: {
                ...facts.accessReview,
                freeze: { ...facts.accessReview.freeze, claimGraph: { ...graph, generationId: fixedInput.baseInputGenerationId } },
              },
            }),
          };
        },
        undefined, { metaById, logQuarantine },
      );
    },
  };
}
