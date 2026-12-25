import { normalizeFailureDomains } from "@shared/lib/safety-score-v9/primitives";
import { canonicalV9DependencyEdgeKey } from "@shared/lib/safety-score-v9/facts";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import {
  createV9EvidenceReference,
  createV9FactStatus,
  notApplicableV9Fact,
  requiredV9Applicability,
} from "@shared/lib/safety-score-v9/evidence";
import {
  collateralExposureV9Path,
  createV9FactGapV3,
} from "@shared/lib/safety-score-v9/reasons";
import { v9FullyBoundReserveFactorEvidence, v9MaturityNotApplicableBoundFact, v9OpenEndedMaturityBoundFact } from "@shared/lib/safety-score-v9/reserve-bound-facts";
import { evaluateV9ReserveExposures } from "@shared/lib/safety-score-v9/backing";
import { createV9GapIndex } from "@shared/lib/safety-score-v9/gap-index";
import { compareText, domainDigest } from "@shared/lib/safety-score-v9/primitives";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import {
  defaultV9DependencyEconomicRole,
  reserveWeightFromPercentages,
  type V9DependencyEconomicRole,
} from "@shared/types/dependency-types";
import type {
  V9AssetFactsV2,
  V9AssetFactsV3,
  V9EffectiveDependenciesV3,
  V9FactStatusV2,
  V9MechanismExitFactV1,
  V9MechanismRiskReviewFactV2,
  V9ReserveExposureFactV2,
} from "@shared/types/safety-score-v9-facts";
import type {
  V9CdpStressCoverageFact,
  V9MechanismRiskReview,
  V9MechanismFactV1,
} from "@shared/types/safety-score-v9-backing";
import { RESERVE_COMPOSITION_TOTAL_TOLERANCE_PCT, type ReserveSlice } from "@shared/types/reserves";
import { computeSafetyScoreV9ReserveExposureKey } from "./fact-set-schema";
import { compileSafetyScoreV9ReserveBoundFacts } from "./extension-reserve-bounds";
import { resolveSliceCustodianDomain } from "./extension-reserves";
import {
  addEvidence,
  addGap,
  collateralExposureMappingIssues,
  assertKnownComponentEvidenceCurrent,
  componentResearchEvidence,
  createAssetBuildContext,
  evidenceHistoryFor,
  missingLocalFact,
  researchEvidence,
  type AssetBuildContext,
} from "./fact-set-context";

export function buildImplementation(context: AssetBuildContext): V9AssetFactsV2["implementation"] {
  if (context.asset.launchedAtSec === null) {
    return {
      status: missingLocalFact(context, {
        componentKey: "implementation-date",
        reasonCode: "missing-implementation-date",
        ownerDomain: "evidence",
        responsibility: "integration-missing",
        policyRuleId: "v9.implementation.launch-date",
        message: "No reviewed implementation launch date is present in the v9 research overlay.",
      }).status,
      launchedAtSec: null,
    };
  }
  const evidenceIds = [researchEvidence(context)];
  assertKnownComponentEvidenceCurrent(context, "implementation-date", evidenceIds);
  return {
    status: createV9FactStatus({
      applicability: requiredV9Applicability("v9.implementation.launch-date"),
      observationState: "known",
      evidenceRefIds: evidenceIds,
    }),
    launchedAtSec: context.asset.launchedAtSec,
  };
}

/**
 * Historical rationale from a typed unavailable-component review. Current cause
 * admission is independent: source/date/scope proofs, never this message, decide
 * whether researched nondisclosure still qualifies as C.
 */
function reviewedUnavailableMessage(
  context: AssetBuildContext,
  componentKey: string,
  observationState: V9FactStatusV2["observationState"],
): string | null {
  if (observationState !== "bounded-unknown") return null;
  const reviewed = context.asset.mechanismReviewedUnavailable?.find((row) => row.componentKey === componentKey);
  if (reviewed === undefined) return null;
  return (
    `Reviewed ${reviewed.reviewedAt}: the ${componentKey} input is not published by the issuer. ` +
    `${reviewed.rationale} Source checked: ${reviewed.sourceUrl}`
  );
}

function normalizeMechanismReview(
  context: AssetBuildContext,
  review: V9MechanismRiskReview,
): V9MechanismRiskReviewFactV2 {
  const evidenceIds = componentResearchEvidence(context, "mechanism-risk-review");
  const normalized: V9MechanismRiskReview & Record<string, unknown> = { ...review };
  const componentGapIds: string[] = [];
  const componentEvidenceIds = new Set<string>();
  let hasStale = false;
  let hasIncomplete = false;

  const metricApplicability =
    "metricApplicability" in normalized
      ? (normalized.metricApplicability as
          | Record<string, { state: string; evidenceRefIds?: string[] }>
          | undefined)
      : undefined;
  if (metricApplicability) {
    const copiedApplicability = { ...metricApplicability };
    (normalized as unknown as Record<string, unknown>).metricApplicability = copiedApplicability;
    for (const [metricKey, applicability] of Object.entries(metricApplicability)) {
      if (applicability.state === "measured") continue;
      copiedApplicability[metricKey] = { ...applicability, evidenceRefIds: evidenceIds };
      for (const evidenceId of evidenceIds) componentEvidenceIds.add(evidenceId);
    }
  }

  function normalizeComponent(
    componentField: string,
    componentKey: string,
    originalFact: V9MechanismFactV1,
    factorKey: string | null,
  ): V9MechanismFactV1 {
    // Components can be equal interned objects but acquire field-specific gaps.
    const fact: V9MechanismFactV1 = {
      ...originalFact,
      ...(originalFact.scopedAssessments == null ? {} : {
        scopedAssessments: originalFact.scopedAssessments.map((fragment) => ({ ...fragment })),
      }),
    };
    const specificEvidenceKey = `mechanism-risk-review:${componentKey}` as const;
    const factEvidenceIds = context.asset.componentEvidence.some(
      (binding) => binding.componentKey === specificEvidenceKey,
    )
      ? componentResearchEvidence(context, specificEvidenceKey)
      : evidenceIds;
    let original = fact.status;
    // Admission must use the bound evidence's clock, not only the reviewed
    // component's state. Expiry removes credit but keeps dated history and
    // lets the ordinary scoped cause resolver distinguish A/B/C from U.
    if (
      original.observationState === "known" &&
      factEvidenceIds.some((evidenceId) => context.evidence.get(evidenceId)?.freshness.state === "stale")
    ) {
      original = {
        ...original,
        applicability: requiredV9Applicability(original.applicability.policyRuleId),
        observationState: "stale",
      };
      fact.quality = null;
    }
    if (original.observationState === "known") {
      assertKnownComponentEvidenceCurrent(context, specificEvidenceKey, factEvidenceIds);
      fact.status = createV9FactStatus({
        applicability: original.applicability,
        observationState: "known",
        evidenceRefIds: factEvidenceIds,
      });
      for (const evidenceId of factEvidenceIds) componentEvidenceIds.add(evidenceId);
      return fact;
    }
    // A missing non-serial component is bounded like a stale or
    // bounded-unknown one: it scores at the bounded-unknown quality and the
    // serial-component rule in the evaluator still fails closed when a
    // required serial claim is absent. Only an unsupported design stays a
    // critical evidence failure.
    const gapId = addGap(
      context,
      createV9FactGapV3({
        gapId: `${context.asset.assetId}:gap:mechanism-review:${componentKey}`,
        reasonCode:
          original.observationState === "unsupported" ? "missing-pillar-evidence" : "bounded-mechanism-review",
        ownerDomain: "backing",
        policyRuleId: original.applicability.policyRuleId,
        observationState: original.observationState,
        responsibility:
          context.asset.mechanismReviewGapDisposition?.componentKeys.includes(componentKey) === true
            ? context.asset.mechanismReviewGapDisposition.responsibility
            : "unresearched",
        path: { kind: "local-component", componentKey: `mechanism-review:${componentKey}` },
        ...(factorKey === null ? {} : {
          causeScope: {
            pillar: "backing" as const, componentKey: `mechanism-review:${componentField}`,
            factorKey, routeKey: null, exposureId: null, requiredDatum: factorKey,
          },
        }),
        message:
          context.asset.mechanismReviewGapDisposition?.componentKeys.includes(componentKey) === true
            ? context.asset.mechanismReviewGapDisposition.rationale
            : (reviewedUnavailableMessage(context, componentKey, original.observationState) ??
              `The ${componentKey} mechanism review is not a current known fact.`),
        evidenceRefIds:
          original.observationState === "stale" || original.observationState === "bounded-unknown"
            ? factEvidenceIds
            : [],
        evidenceHistory: evidenceHistoryFor(context, factEvidenceIds),
      }),
    );
    const applicability =
      original.applicability.state === "unresolved" ? { ...original.applicability, gapId } : original.applicability;
    fact.status = createV9FactStatus({
      applicability,
      observationState: original.observationState,
      evidenceRefIds:
        original.observationState === "stale" || original.observationState === "bounded-unknown"
          ? factEvidenceIds
          : [],
      gapIds: [gapId],
    });
    if (fact.scopedAssessments != null) {
      for (const fragment of fact.scopedAssessments) {
        if (fragment.quality === null) { fragment.status = fact.status; continue; }
        const fragmentEvidence = componentResearchEvidence(context, `reserve-scope:${fragment.scopeId}`);
        const current = fragmentEvidence.length > 0 && fragmentEvidence.every(id => context.evidence.get(id)?.freshness.state === "current");
        fragment.status = current
          ? createV9FactStatus({ applicability: original.applicability, observationState: "known", evidenceRefIds: fragmentEvidence })
          : fact.status;
        if (!current) fragment.quality = null;
        for (const id of fragmentEvidence) componentEvidenceIds.add(id);
      }
    }
    if (original.observationState === "stale") {
      hasStale = true;
      if (!factEvidenceIds.some((evidenceId) => context.evidence.get(evidenceId)?.freshness.state === "stale")) {
        throw new Error(`Mechanism review ${context.asset.assetId}:${componentKey} is stale but its source is current`);
      }
    } else {
      hasIncomplete = true;
    }
    componentGapIds.push(gapId);
    if (fact.status.evidenceRefIds.length > 0) {
      for (const evidenceId of factEvidenceIds) componentEvidenceIds.add(evidenceId);
    }
    return fact;
  }

  for (const [componentField, value] of Object.entries(normalized)) {
    if (value === null || typeof value !== "object" || !("status" in value)) continue;
    const componentFact = value as V9MechanismFactV1;
    if (componentFact.constraints === undefined) {
      normalized[componentField] =
        normalizeComponent(componentField, componentField, componentFact, null);
    } else {
      const normalizedConstraints = componentFact.constraints.map((constraint) => {
        const fact = normalizeComponent(componentField, `${componentField}:${constraint.factKey}`, {
          quality: constraint.quality, status: constraint.status, failureDomains: componentFact.failureDomains,
        }, constraint.factKey);
        return { factKey: constraint.factKey, quality: fact.quality, status: fact.status };
      });
      const statuses = normalizedConstraints.map((constraint) => constraint.status);
      const state = statuses.some((row) => row.observationState === "unsupported") ? "unsupported"
        : statuses.some((row) => row.observationState === "missing") ? "missing"
        : statuses.some((row) => row.observationState === "stale") ? "stale"
        : statuses.some((row) => row.observationState !== "known") ? "bounded-unknown" : "known";
      normalized[componentField] = {
        ...componentFact,
        constraints: normalizedConstraints,
        status: createV9FactStatus({
          applicability: componentFact.status.applicability,
          observationState: state,
          // Supported sibling evidence belongs to its constraint, not an unsupported aggregate.
          evidenceRefIds: state === "unsupported" ? [] : [...new Set(statuses.flatMap((row) => row.evidenceRefIds))],
          gapIds: [...new Set(statuses.flatMap((row) => row.gapIds))],
        }),
      };
    }
  }

  const observationState = hasIncomplete ? "bounded-unknown" : hasStale ? "stale" : "known";
  const normalizedEvidenceIds = [...componentEvidenceIds];
  if (observationState === "known") {
    assertKnownComponentEvidenceCurrent(context, "mechanism-risk-review", normalizedEvidenceIds);
  }
  return {
    status: createV9FactStatus({
      applicability: requiredV9Applicability("v9.backing.mechanism-review"),
      observationState,
      evidenceRefIds: normalizedEvidenceIds,
      gapIds: componentGapIds,
    }),
    review: normalized,
  };
}

export function buildMechanismReview(context: AssetBuildContext): V9MechanismRiskReviewFactV2 {
  if (context.asset.mechanismRiskReview === null) {
    const unresolvedArchetype = context.asset.archetype === "unresolved";
    if (unresolvedArchetype) {
      // A missing archetype is a METHODOLOGY classification failure, not a
      // backing evidence gap: the policy binds missing-archetype to the
      // methodology owner and path (queue-contract reconciliation).
      const gapId = addGap(
        context,
        createV9FactGapV3({
          gapId: `${context.asset.assetId}:gap:mechanism-risk-review`,
          reasonCode: "missing-archetype",
          ownerDomain: "methodology",
          policyRuleId: "v9.backing.mechanism-review",
          observationState: "missing",
          responsibility: "method-unsupported",
          path: { kind: "methodology", componentKey: "mechanism-risk-review" },
          message: "The asset does not yet have a resolved Safety Score v9 mechanism archetype.",
        }),
      );
      return {
        status: createV9FactStatus({
          applicability: requiredV9Applicability("v9.backing.mechanism-review"),
          observationState: "missing",
          gapIds: [gapId],
        }),
        review: null,
      };
    }
    const historyIds = context.asset.componentEvidence.some((binding) => binding.componentKey === "mechanism-risk-review-history")
      ? componentResearchEvidence(context, "mechanism-risk-review-history") : [];
    return {
      status: missingLocalFact(context, {
        componentKey: "mechanism-risk-review",
        // An absent review with a resolved archetype is bounded under the
        // candidate policy: the backing pillar scores at the bounded-unknown
        // quality instead of reason-coding NR.
        reasonCode: "bounded-mechanism-review",
        ownerDomain: "backing",
        responsibility:
          context.asset.mechanismReviewGapDisposition?.responsibility ?? "integration-missing",
        policyRuleId: "v9.backing.mechanism-review",
        evidenceRefIds: historyIds,
        ...(historyIds.some((id) => context.evidence.get(id)?.freshness.state === "stale")
          ? { observationState: "stale" as const } : {}),
        message:
          context.asset.mechanismReviewGapDisposition?.rationale ??
          "No policy-independent archetype mechanism review is present in the v9 overlay.",
      }).status,
      review: null,
    };
  }
  if (context.asset.mechanismRiskReview.archetype !== context.asset.archetype) {
    throw new Error(`Mechanism review archetype mismatch for ${context.asset.assetId}`);
  }
  return normalizeMechanismReview(context, context.asset.mechanismRiskReview);
}

export function buildMechanismExitFacts(context: AssetBuildContext): V9MechanismExitFactV1[] {
  if ((context.asset.mechanismExitFacts?.length ?? 0) === 0) return [];
  const evidenceRefIds = componentResearchEvidence(context, "mechanism-risk-review");
  return context.asset.mechanismExitFacts!.map((fact) => ({
    ...fact,
    evidenceRefIds,
  }));
}

export function buildCdpStressCoverage(context: AssetBuildContext): V9CdpStressCoverageFact | undefined {
  if (context.asset.archetype !== "cdp") return undefined;
  const selected = context.asset.cdpStressCoverage;
  if (selected === undefined) return undefined;
  const fact = structuredClone(selected);
  if (fact.source !== null) {
    fact.evidenceRefIds = [
      addEvidence(
        context,
        createV9EvidenceReference(
          {
            evidenceId: `${context.asset.assetId}:cdp-shock-coverage:${fact.source.journalSha256.slice(0, 16)}`,
            sourceId: "safety-score-v9.cdp-shock-coverage-measurement",
            sourceGenerationId: `cdp-shock-coverage:v1:${fact.source.journalSha256}`,
            disposition: "observed",
            observedAtSec: fact.source.block.timestampUnix,
            url: fact.source.sourcePin.repository,
            contentSha256: fact.source.journalSha256,
            // D12: the owner-ratified 72h stress-measurement freshness bound
            // already gates selection in the CDP shock adapter; the evidence
            // ref now carries the same window.
            maxAgeSec:
              V9_CANDIDATE_POLICY_V1.policy.semantic.backing.structural.cdp.stressMeasurementFreshness.maxAgeSec,
          },
          context.fixedInput.clockSec,
        ),
      ),
    ];
  }
  // Already validated: the extension's `cdpStressCoverage` is parsed at the
  // extension boundary, and this function only rewrites `evidenceRefIds`.
  return fact;
}

function dependencyPathKind(
  role: V9DependencyEconomicRole,
): "serial-dependency" | "collateral-exposure" | "local-component" {
  if (role === "serial-claim") return "serial-dependency";
  return role === "basket-exposure" ? "collateral-exposure" : "local-component";
}

export function buildDependencies(context: AssetBuildContext): V9EffectiveDependenciesV3 {
  const overlay = context.asset.dependencies;
  if (overlay === null) {
    return {
      status: missingLocalFact(context, {
        componentKey: "effective-dependencies",
        reasonCode: "unreviewed-dependency-relationships",
        ownerDomain: "dependency",
        responsibility: "integration-missing",
        policyRuleId: "v9.dependencies.effective-set",
        message: "The exact effective dependency set has not been reviewed for v9.",
      }).status,
      sourceGenerationId: context.extension.sources.researchOverlays.generationId,
      source: "none",
      baseSource: "none",
      dependencyFromLive: false,
      mappedLiveReserveWeight: null,
      fallbackReason: null,
      edges: [],
      diagnostics: { graphState: "unresolved", issueCodes: ["missing-v9-review"], sccMemberAssetIds: [] },
    };
  }

  const source = overlay.dependencyFromLive
    ? context.extension.sources.liveReserves
    : context.extension.sources.researchOverlays;
  const provenance = context.fixedInput.liveReserveProvenanceMap[context.asset.assetId];
  const evidenceIds = overlay.dependencyFromLive ? [] : componentResearchEvidence(context, "dependencies");
  if (overlay.dependencyFromLive && provenance !== undefined) {
    evidenceIds.push(addEvidence(
      context,
      createV9EvidenceReference(
        {
          evidenceId: `${context.asset.assetId}:effective-dependencies`,
          sourceId: provenance.source,
          sourceGenerationId: source.generationId,
          disposition: "observed",
          observedAtSec: provenance.fetchedAt,
          contentSha256: domainDigest("safety-score-v9.effective-dependencies.v1", overlay),
          maxAgeSec: source.maxAgeSec,
        },
        context.fixedInput.clockSec,
      ),
    ));
  }
  let status: V9FactStatusV2;
  const staleLiveEvidence = overlay.dependencyFromLive &&
    evidenceIds.some((id) => context.evidence.get(id)?.freshness.state === "stale");
  if (overlay.dependencyFromLive && provenance === undefined) {
    status = missingLocalFact(context, {
      componentKey: "effective-dependencies",
      reasonCode: "unreviewed-dependency-relationships",
      ownerDomain: "dependency",
      responsibility: "integration-missing",
      policyRuleId: "v9.dependencies.effective-set",
      message: "The retained live reserve dependency graph has no asset fetch provenance.",
      evidenceRefIds: evidenceIds,
    }).status;
  } else if (staleLiveEvidence) {
    status = missingLocalFact(context, {
      componentKey: "effective-dependencies",
      reasonCode: "unreviewed-dependency-relationships",
      ownerDomain: "dependency",
      responsibility: "integration-missing",
      policyRuleId: "v9.dependencies.effective-set",
      message: "The retained live reserve dependency observation exceeds its producer freshness budget.",
      observationState: "stale",
      evidenceRefIds: evidenceIds,
    }).status;
  } else if (overlay.diagnostics.graphState === "valid") {
    assertKnownComponentEvidenceCurrent(context, "dependencies", evidenceIds);
    status = createV9FactStatus({
      applicability: requiredV9Applicability("v9.dependencies.effective-set"),
      observationState: "known",
      evidenceRefIds: evidenceIds,
    });
  } else {
    status = missingLocalFact(context, {
      componentKey: "effective-dependencies",
      reasonCode: "unreviewed-dependency-relationships",
      ownerDomain: "dependency",
      responsibility: "method-unsupported",
      policyRuleId: "v9.dependencies.effective-set",
      message: `The effective dependency graph is ${overlay.diagnostics.graphState}.`,
      observationState: "bounded-unknown",
      evidenceRefIds: evidenceIds,
    }).status;
  }
  return {
    status,
    sourceGenerationId: source.generationId,
    source: overlay.source,
    baseSource: overlay.baseSource,
    dependencyFromLive: overlay.dependencyFromLive,
    mappedLiveReserveWeight: overlay.mappedLiveReserveWeight,
    fallbackReason: overlay.fallbackReason,
    rejectionReasons: overlay.rejectionReasons,
    edges: overlay.edges.map((edge) => {
      const economicRole = edge.economicRole ?? defaultV9DependencyEconomicRole(edge.dependencyType);
      return {
        edgeKey: canonicalV9DependencyEdgeKey(edge.dependencyType, edge.upstreamAssetId, economicRole),
        upstreamAssetId: edge.upstreamAssetId,
        dependencyType: edge.dependencyType,
        pathKind: dependencyPathKind(economicRole),
        weight: edge.weight,
        economicRole,
        evidenceRefIds: evidenceIds,
        failureDomains: edge.failureDomains,
        ...(edge.intermediary === undefined ? {} : { intermediary: edge.intermediary }),
      };
    }),
    diagnostics: overlay.diagnostics,
  };
}

function reserveSourceEvidence(
  context: AssetBuildContext,
  exposureKey: string,
  slices: readonly ReserveSlice[],
): string {
  const source = context.extension.sources.liveReserves;
  const provenance = context.fixedInput.liveReserveProvenanceMap[context.asset.assetId];
  return addEvidence(
    context,
    createV9EvidenceReference(
      {
        evidenceId: `${context.asset.assetId}:reserve:${exposureKey}`,
        sourceId: provenance?.source ?? "report-cards-live-reserves",
        sourceGenerationId: source.generationId,
        disposition: "observed",
        // This budget is the producer-fetch cadence, not the issuer's report
        // cadence. Scoped observations retain their original independent clock.
        observedAtSec: provenance?.fetchedAt ?? source.observedAtSec,
        contentSha256: domainDigest("safety-score-v9.reserve-exposure.v1", slices),
        maxAgeSec: source.maxAgeSec,
      },
      context.fixedInput.clockSec,
    ),
  );
}

function assertCompatibleReserveClassification(
  assetId: string,
  raw: ReserveSlice,
  classification: AssetBuildContext["asset"]["reserveClassifications"][number] | undefined,
): void {
  if (!classification) return;
  for (const [rawField, overlayField] of [
    [raw.assetClass, classification.assetClass],
    [raw.issuerOrObligor, classification.issuerOrObligorKey],
    [raw.liquidityHorizon, classification.liquidityHorizon],
    [raw.maturityDaysMax, classification.maturityDaysMax],
  ] as const) {
    if (rawField !== undefined && overlayField !== null && rawField !== overlayField) {
      throw new Error(`Reserve classification overlay conflicts with exact base facts for ${assetId}`);
    }
  }
}

/**
 * Admitted reserve weights summing to within this of 1 are complete: the gap is
 * float accumulation (e.g. 0.7 + 0.2 + 0.1), not an unidentified holding. Equal
 * to the fact schema's whole-asset denominator conservation tolerance.
 */
const RESERVE_DENOMINATOR_FLOAT_TOLERANCE = 1e-9;

/**
 * v10.48 ceiling: compile the marker's as-if-admitted inputs (exactly what
 * admission would compile were the composition inside its age budget) in a
 * throwaway context, then price them with the ordinary reserve scoring.
 * Nothing compiled here reaches the published asset: no exposure, gap,
 * evidence or dependency edge, only the score.
 *
 * Undefined means that admitted price is not exactly computable (any
 * exception, no admitted envelope, a tracked holding whose price needs an
 * upstream projection, or evidence still stale), and the caller keeps the
 * asset's pre-v10.48 treatment.
 */
function compileExpiredReviewedAdmittedReserveScore(
  context: AssetBuildContext,
  ceiling: NonNullable<AssetBuildContext["asset"]["expiredReviewedReserveComposition"]>,
): number | undefined {
  try {
    const { expiredReviewedReserveComposition: _marker, ...asset } = context.asset;
    const evidenceKeys = new Set(ceiling.researchEvidence.map((evidence) => evidence.evidenceKey));
    const componentKeys = new Set(ceiling.componentEvidence.map((binding) => binding.componentKey));
    const throwaway = createAssetBuildContext(context.fixedInput, context.extension, {
      ...asset,
      reviewedStaticReserveRows: ceiling.admittedReserveRows,
      reserveClassifications: ceiling.reserveClassifications,
      reserveBoundFacts: ceiling.reserveBoundFacts,
      researchEvidence: [
        ...asset.researchEvidence.filter((evidence) => !evidenceKeys.has(evidence.evidenceKey)),
        ...ceiling.researchEvidence,
      ],
      componentEvidence: [
        ...asset.componentEvidence.filter((binding) => !componentKeys.has(binding.componentKey)),
        ...ceiling.componentEvidence,
      ],
    }, context.researchPayloadSha256);
    const admitted = buildReserves(throwaway);
    const statuses = [
      admitted.reserveStatus,
      ...admitted.reserveResiduals.map((residual) => residual.status),
      ...admitted.reserveExposures.flatMap((exposure) => [exposure.status, ...Object.values(exposure.factorStatuses ?? {})]),
    ];
    const serialUpstreamIds =
      context.asset.dependencies?.diagnostics.graphState === "valid" &&
      !context.asset.dependencies.edges.some((edge) => edge.economicRole === "basket-exposure")
        ? context.asset.dependencies.edges
            .filter((edge) => edge.economicRole === "serial-claim")
            .map((edge) => edge.upstreamAssetId)
        : [];
    const serialUpstreamIdSet = new Set(serialUpstreamIds);
    if (admitted.reserveCompositionProvenance === undefined ||
      admitted.reserveExposures.some(
        (exposure) => exposure.trackedAssetId !== null && !serialUpstreamIdSet.has(exposure.trackedAssetId),
      ) ||
      statuses.some((status) => status.observationState === "stale")) return undefined;
    const gaps = [...throwaway.gaps.values()];
    const { score } = evaluateV9ReserveExposures({
      assetId: asset.assetId,
      reserveStatus: admitted.reserveStatus,
      reserveExposures: admitted.reserveExposures,
      reserveResiduals: admitted.reserveResiduals,
      reserveCompositionProvenance: admitted.reserveCompositionProvenance,
      reserveCompositionEvidenceClass: admitted.reserveCompositionEvidenceClass,
      reserveBoundFacts: admitted.reserveBoundFacts,
      gaps,
      gapIndex: createV9GapIndex(gaps),
      resolvedUpstreamExposures: [],
      seriallyResolvedUpstreamAssetIds: serialUpstreamIds,
      asOfSec: context.fixedInput.clockSec,
    }, V9_CANDIDATE_POLICY_V1);
    return score !== null && Number.isFinite(score) ? score : undefined;
  } catch {
    return undefined;
  }
}

export function buildReserves(context: AssetBuildContext): {
  reserveStatus: V9FactStatusV2;
  reserveExposures: V9ReserveExposureFactV2[];
  reserveResiduals: V9AssetFactsV3["reserveResiduals"];
  reserveCompositionEvidenceClass?: V9AssetFactsV3["reserveCompositionEvidenceClass"];
  reserveCompositionProvenance?: V9AssetFactsV3["reserveCompositionProvenance"];
  reserveBoundFacts?: V9AssetFactsV2["reserveBoundFacts"];
  expiredReviewedAdmittedReserveScore?: number;
} {
  if (context.asset.reserveApplicability.state === "not-applicable") {
    if (
      (context.fixedInput.liveReserveMap[context.asset.assetId] ?? []).length > 0 ||
      context.asset.reviewedStaticReserveRows != null
    ) {
      throw new Error(`Reserve applicability for ${context.asset.assetId} conflicts with captured reserve rows`);
    }
    const evidenceIds = [researchEvidence(context)];
    assertKnownComponentEvidenceCurrent(context, "reserve-composition", evidenceIds);
    return {
      reserveStatus: createV9FactStatus({
        applicability: notApplicableV9Fact(
          "v9.backing.reserve-composition",
          context.asset.reserveApplicability.rationale,
        ),
        observationState: "known",
        evidenceRefIds: evidenceIds,
      }),
      reserveExposures: [],
      reserveResiduals: [],
      reserveBoundFacts: compileSafetyScoreV9ReserveBoundFacts(context),
    };
  }

  const liveSlices = context.fixedInput.liveReserveMap[context.asset.assetId] ?? [];
  const reviewedStatic = liveSlices.length === 0 ? (context.asset.reviewedStaticReserveRows ?? null) : null;
  const slices = reviewedStatic?.rows ?? liveSlices;
  const reserveResiduals: V9AssetFactsV3["reserveResiduals"] = [];
  if (slices.length === 0) {
    const hasReserveHistory = context.asset.componentEvidence.some(
      (binding) => binding.componentKey === "reserve-composition-history",
    );
    const reserveHistoryEvidenceIds = hasReserveHistory
      ? componentResearchEvidence(context, "reserve-composition-history")
      : [];
    const expiredPublishedHistory = reserveHistoryEvidenceIds.some(
      (evidenceId) => context.evidence.get(evidenceId)?.freshness.state === "stale",
    );
    // v10.48: when admission rejected a whole-book, verified, dated review for
    // age alone, the fallback names the expired composition instead of claiming
    // the issuer discloses nothing. The rows still earn no credit; they only
    // price the ceiling that keeps the expired reserve component at or below
    // its admitted score. When that admitted price cannot be computed, v10.48
    // does not apply and the asset keeps its pre-v10.48 treatment.
    const expiredCeiling = context.asset.expiredReviewedReserveComposition === undefined
      ? undefined
      : compileExpiredReviewedAdmittedReserveScore(context, context.asset.expiredReviewedReserveComposition);
    // v10.64: a withdrawn book's ceiling binds without renaming the gap.
    const expiredReviewedComposition = expiredCeiling !== undefined &&
      context.asset.expiredReviewedReserveComposition?.withdrawn !== true;
    const reserveStatus = missingLocalFact(context, {
        componentKey: "reserve-composition",
        reasonCode: expiredReviewedComposition ? "expired-reviewed-reserve-composition" : "missing-reserve-composition",
        ownerDomain: "backing",
        responsibility: "unresearched",
        policyRuleId: "v9.backing.reserve-composition",
        message: expiredReviewedComposition
          ? "The reviewed whole-book reserve composition is older than the v9 age budget."
          : expiredPublishedHistory
            ? "The last published reserve composition is older than the v9 freshness bound."
            : "No reserve composition is present in the exact fixed input.",
        ...(expiredPublishedHistory
          ? { observationState: "stale" as const, evidenceRefIds: reserveHistoryEvidenceIds }
          : {}),
    }).status;
    return {
      reserveStatus,
      reserveExposures: [],
      reserveResiduals: [{ residualId: "unidentified", weight: 1, status: reserveStatus }],
      reserveBoundFacts: compileSafetyScoreV9ReserveBoundFacts(context),
      ...(expiredCeiling === undefined ? {} : { expiredReviewedAdmittedReserveScore: expiredCeiling }),
    };
  }

  const grouped = new Map<string, ReserveSlice[]>();
  for (const slice of slices) {
    if (!slice.name.trim()) throw new Error(`Reserve slice for ${context.asset.assetId} has no stable identity`);
    const key = computeSafetyScoreV9ReserveExposureKey(slice);
    grouped.set(key, [...(grouped.get(key) ?? []), slice]);
  }
  const classificationByKey = new Map(
    context.asset.reserveClassifications.map((classification) => [classification.exposureKey, classification]),
  );
  const consumedClassifications = new Set<string>();
  const exposures: V9ReserveExposureFactV2[] = [];
  const envelopeGapIds: string[] = [];
  const envelopeEvidenceIds: string[] = [];
  const residuals: V9AssetFactsV3["reserveResiduals"] = reserveResiduals;
  if (
    reviewedStatic &&
    !context.asset.componentEvidence.some((binding) => binding.componentKey === "reviewed-static-reserves")
  ) {
    throw new Error(`Reviewed static reserve admission has no bound evidence for ${context.asset.assetId}`);
  }
  const reviewedStaticEvidenceIds = reviewedStatic
    ? componentResearchEvidence(context, "reviewed-static-reserves")
    : [];
  const reserveBoundFacts = compileSafetyScoreV9ReserveBoundFacts(context);
  // Aggregate before testing the allowance: splitting one opaque book across
  // several published categories cannot manufacture de-minimis treatment.
  let publishedResidualShare = 0;
  let measuredBookShare = 0;
  for (const slice of slices) {
    measuredBookShare += slice.pct / 100;
    const published = reviewedStatic !== null ? slice.publishedResidualCategory
      : classificationByKey.get(computeSafetyScoreV9ReserveExposureKey(slice))?.publishedResidualCategory;
    if (published) publishedResidualShare += slice.pct / 100;
  }
  const publishedResidualsAreDeMinimis =
    Math.abs(measuredBookShare - 1) <= RESERVE_DENOMINATOR_FLOAT_TOLERANCE &&
    publishedResidualShare > 0 &&
    publishedResidualShare <= V9_CANDIDATE_POLICY_V1.policy.semantic.backing.reserve.publishedResidualDeMinimisMaxShare;

  for (const [exposureKey, groupedSlices] of [...grouped].sort(([left], [right]) => compareText(left, right))) {
    const raw = groupedSlices[0]!;
    if (
      groupedSlices.some(
        (slice) =>
          stableJsonStringifyV1({ ...slice, pct: undefined }) !== stableJsonStringifyV1({ ...raw, pct: undefined }),
      )
    ) {
      throw new Error(`Reserve exposure identity ${exposureKey} is ambiguous for ${context.asset.assetId}`);
    }
    const sourcePercentages = groupedSlices.map((slice) => slice.pct).sort((a, b) => a - b);
    const weight = reserveWeightFromPercentages(sourcePercentages);
    if (weight > 1.000001) throw new Error(`Reserve exposure ${exposureKey} exceeds full notional weight`);
    const classification = classificationByKey.get(exposureKey);
    if (classification) consumedClassifications.add(exposureKey);
    assertCompatibleReserveClassification(context.asset.assetId, raw, classification);
    // A keyed zero-balance category still consumes its reviewed identity, but
    // it is not an economic exposure and cannot satisfy the positive-weight
    // compiled exposure contract.
    if (weight === 0) continue;
    const disposition = classification?.trackedAssetDisposition;
    const producerOwnLiability = reviewedStatic === null && raw.selfReferential === true;
    const reviewedOwnLiability = disposition === "own-liability";
    const classificationKey = `reserve-classification:${exposureKey}` as const;
    const reviewEvidenceIds = reviewedOwnLiability
      ? componentResearchEvidence(context, classificationKey, evidence =>
        evidence.sourceId === "stablecoin-meta.reserve-review" &&
        (!producerOwnLiability || evidence.freshness.state !== "stale"))
      : [];
    if (reviewedOwnLiability && !producerOwnLiability) {
      // The affirmative decision must be bound to this row: its review digest
      // carries the classification key and names the reviewed identity. A
      // disposition alone, however genuine the bound review, is an overlay
      // edit that quarantines the asset rather than zeroing its score.
      const decision = classification?.ownLiabilityDecision;
      if (!decision || reviewEvidenceIds.length === 0 ||
        classification!.classificationKey !== `registry-reviewed:${exposureKey}:${decision.reviewKey}`) {
        throw new Error(
          `Own-liability reserve classification ${exposureKey} has no affirmative reviewed decision for ${context.asset.assetId}`,
        );
      }
    }
    const selfReferential = producerOwnLiability || reviewedOwnLiability;
    if (selfReferential && (classification?.unclassifiedResidual || raw.unclassifiedResidual)) {
      throw new Error(`Own-liability reserve classification ${exposureKey} conflicts with an unclassified residual for ${context.asset.assetId}`);
    }
    const sourceEvidenceIds = reviewedStatic
      ? reviewedStaticEvidenceIds
      : [reserveSourceEvidence(context, exposureKey, groupedSlices)];
    const evidenceIds = reviewEvidenceIds.length > 0
      ? [...new Set([...sourceEvidenceIds, ...reviewEvidenceIds])]
      : sourceEvidenceIds;
    if (classification?.unclassifiedResidual || (reviewedStatic !== null && raw.unclassifiedResidual)) {
      const tail = missingLocalFact(context, {
        componentKey: `reserve-residual:${exposureKey}`,
        reasonCode: (reviewedStatic !== null ? raw.publishedResidualCategory : classification?.publishedResidualCategory) &&
          publishedResidualsAreDeMinimis
          ? "bounded-unknown-reserve-exposure" : "partial-reserve-review",
        ownerDomain: "backing",
        responsibility: "unresearched", policyRuleId: "v9.backing.reserve-composition",
        message: `The measured ${raw.name.trim()} reserve remainder is unclassified.`,
        evidenceRefIds: evidenceIds, causeScope: { pillar: "backing", componentKey: "reserve-residual",
          factorKey: null, routeKey: null, exposureId: exposureKey, requiredDatum: "reserveClassification" },
      });
      residuals.push({ residualId: exposureKey, weight, status: tail.status });
      envelopeGapIds.push(tail.gapId);
      envelopeEvidenceIds.push(...sourceEvidenceIds);
      continue;
    }
    const trackedAssetId = selfReferential || disposition === "reviewed-non-link"
      ? null
      : (raw.coinId ?? classification?.trackedAssetId ?? null);
    const issuerOrObligorKey = classification?.issuerOrObligorKey ?? raw.issuerOrObligor ?? null;
    const rawCustodianDomain = selfReferential ? null : resolveSliceCustodianDomain(raw);
    // A token link may describe strategy denomination, not a direct holding.
    const assetClass = classification?.assetClass ?? raw.assetClass ?? null;
    const failureDomains = normalizeFailureDomains([
      ...(classification?.failureDomains ?? []),
      ...(issuerOrObligorKey ? [{ kind: "reserve-issuer" as const, key: issuerOrObligorKey }] : []),
      ...(trackedAssetId ? [{ kind: "reserve-issuer" as const, key: `asset:${trackedAssetId}` }] : []),
      ...(rawCustodianDomain ? [rawCustodianDomain] : []),
    ]);
    // Obligor identity is an independent concentration factor, not a gate on
    // the admitted asset class or the holding's known liquidity and maturity.
    const classificationKnown = assetClass !== null;
    let status: V9FactStatusV2;
    if (!selfReferential && !classificationKnown) {
      const gapId = addGap(
        context,
        createV9FactGapV3({
          gapId: `${context.asset.assetId}:gap:reserve:${exposureKey}`,
          reasonCode: "material-reserve-slice-unstructured",
          ownerDomain: "backing",
          policyRuleId: "v9.backing.reserve-classification",
          observationState: "bounded-unknown",
          responsibility: "integration-missing",
          path: collateralExposureV9Path(exposureKey),
          message: "The captured reserve slice lacks an admitted asset-class classification.",
          evidenceRefIds: evidenceIds,
          evidenceHistory: evidenceHistoryFor(context, evidenceIds),
        }),
      );
      envelopeGapIds.push(gapId);
      status = createV9FactStatus({
        applicability: requiredV9Applicability("v9.backing.reserve-classification"),
        observationState: "bounded-unknown",
        evidenceRefIds: evidenceIds,
        gapIds: [gapId],
      });
    } else if (evidenceIds.some((evidenceId) => context.evidence.get(evidenceId)?.freshness.state === "stale")) {
      const auditedFallback = reviewedStatic?.provenance === "audited-fallback";
      const gapId = addGap(
        context,
        createV9FactGapV3({
          gapId: `${context.asset.assetId}:gap:reserve:${exposureKey}:stale`,
          // Keep the original report's provenance distinct from the current-datum cause.
          reasonCode: auditedFallback ? "stale-audited-reserve-composition" : "partial-reserve-review",
          ownerDomain: "backing",
          policyRuleId: "v9.backing.reserve-freshness",
          observationState: "stale",
          responsibility: reviewedStatic ? "published-evidence-expired" : "producer-failed",
          path: collateralExposureV9Path(exposureKey),
          message: auditedFallback
            ? "The independently audited reserve composition is older than the v9 freshness bound."
            : "The last-known reserve exposure is older than the v9 freshness bound.",
          evidenceRefIds: evidenceIds,
          evidenceHistory: evidenceHistoryFor(context, evidenceIds),
        }),
      );
      envelopeGapIds.push(gapId);
      status = createV9FactStatus({
        applicability: requiredV9Applicability("v9.backing.reserve-classification"),
        observationState: "stale",
        evidenceRefIds: evidenceIds,
        gapIds: [gapId],
      });
    } else {
      assertKnownComponentEvidenceCurrent(context, `reserve:${exposureKey}`, evidenceIds);
      status = createV9FactStatus({
        applicability: requiredV9Applicability("v9.backing.reserve-classification"),
        observationState: "known",
        evidenceRefIds: evidenceIds,
      });
    }
    envelopeEvidenceIds.push(...sourceEvidenceIds);
    const liquidityHorizon = classification?.liquidityHorizon ?? raw.liquidityHorizon ?? null;
    const maturityDaysMax = classification?.maturityDaysMax ?? raw.maturityDaysMax ?? null;
    // Maturity is scoring-not-applicable for policy-listed classes (the evaluator
    // already scores it so), or where an admitted, current, exposure-scoped
    // all-in-scope bound fact concludes it is not applicable (the evaluator
    // already covers it at 100). Publish that applicability instead of a U gap
    // no research could close. Stale envelopes keep their freshness gap.
    const maturityNotApplicableClass = assetClass !== null &&
      V9_CANDIDATE_POLICY_V1.policy.semantic.backing.reserve.maturityNotApplicableClasses.includes(assetClass);
    const maturityNotApplicableBound = maturityDaysMax === null && !maturityNotApplicableClass
      ? v9MaturityNotApplicableBoundFact(exposureKey, reserveBoundFacts, context.fixedInput.clockSec) : undefined;
    const openEndedMaturityBound = !maturityNotApplicableClass
      ? v9OpenEndedMaturityBoundFact(exposureKey, reserveBoundFacts, context.fixedInput.clockSec) : undefined;
    const factorStatuses: NonNullable<V9ReserveExposureFactV2["factorStatuses"]> = {};
    const name = raw.name.trim();
    const exposure: V9ReserveExposureFactV2 = {
      exposureKey,
      classificationKey: classification?.classificationKey ?? `base:${exposureKey}`,
      sourceGenerationId: reviewedStatic
        ? context.extension.sources.researchOverlays.generationId
        : context.extension.sources.liveReserves.generationId,
      provenance: reviewedStatic ? reviewedStatic.provenance : "live",
      ...(reviewedStatic
        ? {
            evidenceClass: reviewedStatic.evidenceClass,
            ...(reviewedStatic.sourceKind == null ? {} : { sourceKind: reviewedStatic.sourceKind, scopeId: reviewedStatic.scopeId }),
          }
        : {}),
      status,
      factorStatuses,
      name: selfReferential && !name.startsWith("Self-referential claim (") ? `Self-referential claim (${name})` : name,
      weight,
      // Decimal percentages can coincide after division by 100. Preserve
      // the original operands for the independent same-parent claim sum.
      ...(trackedAssetId ? { sourcePercentages } : {}),
      trackedAssetId,
      ...(selfReferential ? { selfReferential: true as const } : {}),
      assetClass,
      issuerOrObligorKey,
      riskFactors: classification?.riskFactors ?? raw.riskFactors ?? [],
      liquidityHorizon,
      maturityDaysMax,
      failureDomains,
    };
    const boundFactorEvidence = status.observationState === "known"
      ? v9FullyBoundReserveFactorEvidence(exposure, reserveBoundFacts, V9_CANDIDATE_POLICY_V1.policy.semantic.backing, context.fixedInput.clockSec)
      : { liquidity: [], maturity: [] };
    for (const [factorKey, requiredDatum, missing] of [
      ["assetClass", "assetClass", assetClass === null],
      ["liquidity", "liquidityHorizon", liquidityHorizon === null || liquidityHorizon === "unknown"],
      ["maturity", "maturityDaysMax", maturityDaysMax === null],
      ["obligorConcentration", "issuerOrObligorKey", issuerOrObligorKey === null],
    ] as const) {
      if (selfReferential) {
        factorStatuses[factorKey] = status.observationState === "known" ? createV9FactStatus({
          applicability: notApplicableV9Fact("v9.backing.reserve-classification", "Own-liability claims earn zero reserve credit."),
          observationState: "known",
          evidenceRefIds: evidenceIds,
        }) : status;
        continue;
      }
      if (factorKey === "maturity" && status.observationState !== "stale" && openEndedMaturityBound !== undefined) {
        factorStatuses.maturity = createV9FactStatus({
          applicability: requiredV9Applicability("v9.backing.reserve-classification"),
          observationState: "known",
          evidenceRefIds: [...new Set([...evidenceIds, ...openEndedMaturityBound.status.evidenceRefIds])],
        });
        continue;
      }
      if (factorKey === "maturity" && status.observationState !== "stale" &&
        (maturityNotApplicableClass || maturityNotApplicableBound !== undefined)) {
        factorStatuses.maturity = createV9FactStatus({
          applicability: notApplicableV9Fact("v9.backing.reserve-classification", maturityNotApplicableBound === undefined
            ? `Maturity is scoring-not-applicable for the admitted ${assetClass} reserve class.`
            : `Reviewed bound fact ${maturityNotApplicableBound.fact.factKey} establishes maturity is not applicable to the whole exposure.`),
          observationState: "known",
          evidenceRefIds: [...new Set([...evidenceIds, ...(maturityNotApplicableBound?.status.evidenceRefIds ?? [])])],
        });
        continue;
      }
      if (missing && (factorKey === "liquidity" || factorKey === "maturity") && boundFactorEvidence[factorKey].length > 0) {
        factorStatuses[factorKey] = createV9FactStatus({
          applicability: requiredV9Applicability("v9.backing.reserve-classification"),
          observationState: "known",
          evidenceRefIds: [...new Set([...evidenceIds, ...boundFactorEvidence[factorKey]])],
        });
        continue;
      }
      factorStatuses[factorKey] = missing || status.observationState === "stale"
        ? missingLocalFact(context, {
            componentKey: `reserve:${exposureKey}:${factorKey}`, reasonCode: "material-reserve-slice-unstructured",
            ownerDomain: "backing",
            responsibility: !missing && status.observationState === "stale"
              ? reviewedStatic ? "published-evidence-expired" : "producer-failed"
              : "unresearched",
            policyRuleId: "v9.backing.reserve-classification",
            path: collateralExposureV9Path(exposureKey),
            observationState: !missing && status.observationState === "stale" ? "stale" : "missing",
            evidenceRefIds: evidenceIds, message: `The ${requiredDatum} factor for ${raw.name.trim()} is not current and known.`,
            causeScope: { pillar: "backing", componentKey: "reserve-exposure", factorKey, routeKey: null,
              exposureId: exposureKey, requiredDatum },
          }).status
        : createV9FactStatus({ applicability: requiredV9Applicability("v9.backing.reserve-classification"),
            observationState: "known", evidenceRefIds: evidenceIds });
    }
    exposures.push(exposure);
  }
  const unconsumed = [...classificationByKey.keys()].filter((key) => !consumedClassifications.has(key));
  if (unconsumed.length > 0) {
    throw new Error(
      `Reserve classifications do not match captured exposures for ${context.asset.assetId}: ${unconsumed}`,
    );
  }
  const envelopeEvidenceRefIds = [...new Set(envelopeEvidenceIds)];
  let admittedWeight = reserveWeightFromPercentages(slices.map((slice) => slice.pct));
  if (admittedWeight > 1 + RESERVE_COMPOSITION_TOTAL_TOLERANCE_PCT / 100) {
    throw new Error(`Reserve rows and remainders exceed the whole-asset denominator for ${context.asset.assetId}`);
  }
  if (admittedWeight > 1) {
    const excess = admittedWeight - 1;
    // Match approved static composition rounding: correct one positive financial
    // row, never a known-only denominator, and never erase an identified dust row.
    let reconciliationRow: { weight: number; sourcePercentages?: number[] } | undefined;
    for (let index = exposures.length - 1; index >= 0; index--) {
      if (exposures[index]!.weight > excess) { reconciliationRow = exposures[index]; break; }
    }
    if (reconciliationRow === undefined) {
      for (let index = residuals.length - 1; index >= 0; index--) {
        if (residuals[index]!.weight > excess) { reconciliationRow = residuals[index]; break; }
      }
    }
    if (reconciliationRow === undefined) throw new Error(`Reserve rounding has no positive reconciliation row for ${context.asset.assetId}`);
    reconciliationRow.weight -= excess;
    // The reconciled share now owns this row, not its pre-reconciliation percentages.
    delete reconciliationRow.sourcePercentages;
    admittedWeight = 1;
  }
  if (1 - admittedWeight > RESERVE_DENOMINATOR_FLOAT_TOLERANCE) {
    const tail = missingLocalFact(context, {
      componentKey: "reserve-residual:unidentified", reasonCode: "partial-reserve-review", ownerDomain: "backing",
      responsibility: "unresearched", policyRuleId: "v9.backing.reserve-composition",
      message: "The remaining whole-asset reserve share has no identified holding.",
      evidenceRefIds: envelopeEvidenceRefIds,
      causeScope: { pillar: "backing", componentKey: "reserve-residual", factorKey: null, routeKey: null,
        exposureId: "unidentified", requiredDatum: "reserveCompositionRemainder" },
    });
    residuals.push({ residualId: "unidentified", weight: 1 - admittedWeight, status: tail.status });
    envelopeGapIds.push(tail.gapId);
  }
  if (envelopeGapIds.length === 0) {
    assertKnownComponentEvidenceCurrent(context, "reserve-composition", envelopeEvidenceRefIds);
  }
  let compositionStrength: Pick<V9AssetFactsV3, "reserveCompositionEvidenceClass" | "reserveCompositionProvenance"> | undefined;
  for (const id of envelopeEvidenceRefIds) {
    const reference = context.evidence.get(id);
    if (reference && reference.disposition !== "rejected" && reference.rejection === null && reference.freshness.state !== "stale") {
      compositionStrength = { reserveCompositionProvenance: reviewedStatic?.provenance ?? "live" };
      if (reviewedStatic) compositionStrength.reserveCompositionEvidenceClass = reviewedStatic.evidenceClass;
      break;
    }
  }
  return {
    reserveStatus: createV9FactStatus({
      applicability: requiredV9Applicability("v9.backing.reserve-composition"),
      observationState: envelopeGapIds.length > 0 ? "bounded-unknown" : "known",
      evidenceRefIds: envelopeEvidenceRefIds,
      gapIds: envelopeGapIds,
    }),
    reserveExposures: exposures,
    reserveResiduals: residuals,
    ...compositionStrength,
    reserveBoundFacts,
  };
}

export function buildCustodyFailureDomains(
  context: AssetBuildContext,
): V9AssetFactsV3["custodyFailureDomains"] {
  const domains = context.asset.custodyFailureDomains;
  if (!domains || domains.length === 0) return undefined;
  const evidenceIds = componentResearchEvidence(context, "custody-profile");
  assertKnownComponentEvidenceCurrent(context, "custody-profile", evidenceIds);
  return {
    status: createV9FactStatus({
      applicability: requiredV9Applicability("v9.backing.custody-profile"),
      observationState: "known",
      evidenceRefIds: evidenceIds,
    }),
    failureDomains: normalizeFailureDomains(domains),
  };
}

export function reconcileCollateralDependencyMappings(
  context: AssetBuildContext,
  dependencies: V9EffectiveDependenciesV3,
  reserveExposures: readonly V9ReserveExposureFactV2[],
): V9EffectiveDependenciesV3 {
  const mappingIssues = collateralExposureMappingIssues(dependencies.edges, reserveExposures);
  if (mappingIssues.length === 0) return dependencies;

  const evidenceRefIds = [
    ...new Set([
      ...dependencies.status.evidenceRefIds,
      ...reserveExposures.flatMap((exposure) => exposure.status.evidenceRefIds),
    ]),
  ].sort(compareText);
  // A missing reserve envelope is only a producer failure when a reserve
  // producer was expected at all. `liveToFallbackCoins` is exactly the set of
  // assets that declare a `liveReservesConfig` but published no scoring-grade
  // snapshot this run (`summarizeCollateralDriftFromLiveReserveMap`), so the
  // union with `liveReserveMap` is precisely "this asset has a live-reserve
  // adapter". An asset in neither has no producer to fail: its envelope gap is
  // a method limit, not a misattributed producer failure (owner ruling
  // 2026-07-29, usdh-hubble).
  const liveReserveProducerExpected =
    context.fixedInput.liveReserveMap[context.asset.assetId] != null ||
    context.fixedInput.liveToFallbackCoins.includes(context.asset.assetId);
  const omittedCuratedEnvelope =
    reserveExposures.length === 0 &&
    dependencies.source === "curated-reserve" &&
    dependencies.edges.some((edge) => edge.economicRole === "basket-exposure");
  const producerOmittedCuratedEnvelope = omittedCuratedEnvelope && liveReserveProducerExpected;
  const unsupportedCuratedEnvelope = omittedCuratedEnvelope && !liveReserveProducerExpected;
  const status =
    dependencies.status.observationState === "known"
      ? missingLocalFact(context, {
          componentKey: "effective-dependencies",
          reasonCode: "unreviewed-dependency-relationships",
          ownerDomain: "dependency",
          responsibility: producerOmittedCuratedEnvelope
            ? "producer-failed"
            : unsupportedCuratedEnvelope
              ? "method-unsupported"
              : "integration-missing",
          policyRuleId: "v9.dependencies.edge-exposure-mapping",
          message: producerOmittedCuratedEnvelope
            ? "Reviewed collateral identities exist, but the exact fixed input contains no reserve envelope to reconcile."
            : unsupportedCuratedEnvelope
              ? "Reviewed collateral identities exist, but no live-reserve adapter is configured for this asset, so no reserve envelope can be measured."
              : "A collateral dependency edge lacks an exact mapping to the captured reserve exposures.",
          observationState: "bounded-unknown",
          evidenceRefIds,
        }).status
      : dependencies.status;
  return {
    ...dependencies,
    status,
    diagnostics: {
      graphState: dependencies.diagnostics.graphState === "valid" ? "unresolved" : dependencies.diagnostics.graphState,
      issueCodes: [...new Set([...dependencies.diagnostics.issueCodes, ...mappingIssues])].sort(compareText),
      sccMemberAssetIds: dependencies.diagnostics.sccMemberAssetIds,
    },
  };
}
