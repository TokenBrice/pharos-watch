import { evaluateV9EconomicControl } from "@shared/lib/safety-score-v9/control";
import type { V9EconomicControlAssetFacts } from "@shared/lib/safety-score-v9/control-primitives";
import { evaluateV9Exit } from "@shared/lib/safety-score-v9/exit";
import { evaluateV9FactSet } from "@shared/lib/safety-score-v9/evaluate-set";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { resolveV9PublicWitnessTexts } from "@shared/types/safety-score-v9-public-witness-texts";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { V9FactStatusV2 } from "@shared/types/safety-score-v9-facts";
import type { ReserveSlice } from "@shared/types/reserves";
import { describe, expect, it } from "vitest";
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import {
  normalizeFixedInput,
  type ReportCardsFixedInput,
} from "../report-cards-fixed-input";
import {
  createReportCardsFixedInput,
  type ReportCardsFixedInputDraft,
} from "../../test-helpers/report-cards-fixed-input";
import {
  compileSafetyScoreV9FactSetFromNormalizedInput,
  compileSafetyScoreV9FactSetWithIsolationFromValidatedExtension,
  materializeSafetyScoreV9FactSetExtension,
  compileSafetyScoreV9FactSetFromFixedInput,
} from "../safety-score-v9/fact-set";
import { buildSafetyScoreV9Candidate } from "../safety-score-v9/candidate";
import {
  buildSafetyScoreV9BaselineExtension,
  buildSafetyScoreV9BaselineExtensionFromNormalizedInput,
  type V9ExtensionRegistryMeta,
  buildReviewedReserveClassifications,
} from "../safety-score-v9/extension";
import { buildSafetyScoreV9MechanismReview } from "../safety-score-v9/extension-mechanism";
import {
  makeV9FixedInput,
  v9NotApplicableStatus,
  v9Status,
  v9TestClockSec,
  V9_FIXTURE_CLOCK_SEC as AS_OF_SEC,
  makeV9TwoAssetFixedInput,
  makeV9Extension,
} from "../../test-helpers/v9-fixed-input";
import { parseReserveCompositionRow } from "../live-reserves/store-row-decoding";
import { rebuildFixed } from "./safety-score-v9-fact-set.test-support";
import { dependencyReserveSlices } from "../safety-score-v9/extension-reserves";
import { deriveEffectiveDependencySet } from "@shared/lib/dependency-derivation";
import dusdCoin from "@shared/data/stablecoins/coins/dusd-alto.json";
import dusdReserveEnvelope from "@shared/data/stablecoins/domains/reserves/dusd-alto.json";
import type { PipelineGapByAssetId } from "@shared/lib/report-cards-fixed-input-identity";
import { getRedemptionBackstopConfig } from "@shared/lib/redemption-backstops";
import { findV9CauseEvidenceBindingIssues } from "@shared/lib/safety-score-v9/evidence";
import { createV9FactGapV3 } from "@shared/lib/safety-score-v9/reasons";
import type { V9EvidenceCauseScope, V9EvidenceGapClassification } from "@shared/types/safety-score-v9-causes";
import type { RedemptionReserveQuarantineReason } from "../accepted-reserve-generation";
import {
  captureRedemptionReserveQuarantine, resolveRedemptionReserveQuarantineCause,
} from "../safety-score-v9/redemption-reserve-quarantine";

const miniCapture = readGzipJsonFixture<{ draft: ReportCardsFixedInputDraft }>(
  new URL("./fixtures/safety-score-v9-rateable-mini-capture.json.gz", import.meta.url),
);
const septemberUsdy = readGzipJsonFixture<V9ExtensionRegistryMeta>(
  new URL("./fixtures/safety-score-v9-usdy-september-reserves.json.gz", import.meta.url),
);

/**
 * VERITAS fact-contract repros (VER-006/007/008/009/011/012 plus the VERITAS-II
 * mechanism-overlay expiry finding). Consolidated from six single-incident
 * files; every assertion and VER-0xx describe name is preserved verbatim.
 */


const DEFAULT_RESERVES: readonly ReserveSlice[] = [
  {
    name: "Custodied cash",
    pct: 100,
    risk: "very-low",
    assetClass: "cash",
    issuerOrObligor: "issuer:alpha",
    riskFactors: ["custody", "counterparty"],
    liquidityHorizon: "immediate",
    maturityDaysMax: 0,
  },
];

function requiredStatus(observationState: "known" | "missing", rule: string): V9FactStatusV2 {
  return v9Status(observationState, rule, { evidenceRefId: `evidence:${rule}`, gapId: `gap:${rule}` });
}

function notApplicableStatus(rule: string): V9FactStatusV2 {
  return v9NotApplicableStatus(rule, {
    rationale: "Reviewed as not applicable for the VERITAS fixture.",
    evidenceRefIds: [],
  });
}

/** The shared zero-route VERITAS capture: a reviewed-complete empty DEX surface. */
function exactFixedInput(reserves: readonly ReserveSlice[] = DEFAULT_RESERVES) {
  const fixed = makeV9FixedInput({
    sourceGeneration: `report-cards:veritas:${AS_OF_SEC}`,
    registryRevision: "registry:veritas",
    pegMethodologyVersion: "peg:veritas-v1",
    dexMethodologyVersion: "dex:veritas-v1",
    reserves,
    aggregateCirculating: { peggedUSD: 10_000_000 },
    dexOverrides: {
      liquidityScore: 0,
      concentrationHhi: 0,
      poolCount: 0,
      chainCount: 0,
      effectiveTvlUsd: 0,
      balanceMeasuredTvlUsd: 0,
      organicMeasuredTvlUsd: 0,
      exitRouteObservations: [],
      exitRouteObservationCoverage: {
        status: "populated",
        capabilityMatrixVersion: "veritas-zero-route-v1",
        retainedPoolCount: 0,
        observationCount: 0,
        scoreEligibleObservationCount: 0,
        scoreEligiblePoolCount: 0,
        unsupportedPoolCount: 0,
        evidenceCounts: {},
        unsupportedReasons: {},
      },
    },
  });
  fixed.dexDeploymentSupplyCoverageById.alpha = {
    totalSupplyUsd: 10_000_000,
    observedSupplyUsd: 0,
    verifiedNoPoolsSupplyUsd: 10_000_000,
    providerInaccessibleSupplyUsd: 0,
    unknownSupplyUsd: 0,
    observedSupplyRatio: 0,
    verifiedNoPoolsSupplyRatio: 1,
    providerInaccessibleSupplyRatio: 0,
    unknownSupplyRatio: 0,
    unknownChains: [],
  };
  return rebuildFixed(fixed);
}

function baselineExtension(fixedInput: ReturnType<typeof exactFixedInput>) {
  return structuredClone(
    buildSafetyScoreV9BaselineExtension(fixedInput, {
      metaById: new Map([
        [
          "alpha",
          {
            id: "alpha",
            mechanismArchetype: "fiat-cash" as const,
            launchDate: "2020-01-01",
          },
        ],
      ]),
    }),
  );
}

// VER-006 guards the native compiler/evaluator/publication path for explicit
// reviewed-complete zero-route coverage.
describe("VERITAS finding VER-006: zero-route completeness is compiled as missing evidence", () => {
  it("keeps native V3 reviewed-complete empty coverage measured-adverse and rateable through publication", () => {
    const fixedInput = exactFixedInput();
    const extension = baselineExtension(fixedInput);
    const pipeline = buildSafetyScoreV9Candidate({
      fixedInput,
      extension,
      publishedAtSec: AS_OF_SEC,
    });
    const compiled = pipeline.compiledFacts;
    const asset = compiled.assets[0]!;
    const evaluated = pipeline.evaluatedSet.assets[0]!;
    const actual = evaluated.exit;
    const expected = evaluateV9Exit(
      { circulatingUsd: 10_000_000, supplyObservedAtSec: AS_OF_SEC - 100, portfolioStatus: "reviewed-complete", routes: [] },
      V9_CANDIDATE_POLICY_V1,
    );

    expect(asset.exitStatus.observationState).toBe("known");
    expect(asset.exitRoutes).toEqual([]);
    expect(actual).toEqual(expected);
    expect(actual).toMatchObject({ score: 0, reasons: expect.arrayContaining(["no-viable-exit-path"]) });
    expect(evaluated.scoreInput.pillars.exit.reasons).toContainEqual(
      expect.objectContaining({
        code: "no-viable-exit-path",
        responsibility: "measured-adverse",
        cause: "D",
        causeProof: {
          cause: "D",
          adverseFactId: "alpha:exit:empty-route-inventory",
          evidenceRefIds: ["alpha:exit-route-observation-coverage"],
        },
      }),
    );
    expect(evaluated.trace.finalScore).not.toBeNull();
    expect(evaluated.trace.finalGrade).not.toBe("NR");

    const card = resolveV9PublicWitnessTexts(pipeline.candidate.cards[0]!);
    expect(card.pillars.exit.score).toBe(0);
    expect(card.grade).not.toBe("NR");
    expect(card.score).not.toBeNull();
    expect(card.scoreTrace.adverseAttribution.items).toContainEqual(
      expect.objectContaining({
        source: "reason",
        responsibility: "measured-adverse",
        path: "exit:no-viable-exit-path",
      }),
    );
  });

  it.each(["uncatalogued-chain", "unsupported-chain", "missing-proof", "partial-denominator"] as const)(
    "cannot promote a locally empty census with %s supply into global exhaustion",
    (remainder) => {
      const draft = exactFixedInput();
      const point = {
        current: 1_000_000,
        circulatingPrevDay: 1_000_000,
        circulatingPrevWeek: 1_000_000,
        circulatingPrevMonth: 1_000_000,
      };
      draft.chainCirculatingById.alpha = {
        ethereum: { ...point, current: 9_000_000 },
        "non-census-chain": point,
      };
      const proof = draft.dexDeploymentSupplyCoverageById.alpha!;
      proof.verifiedNoPoolsSupplyUsd = 9_000_000;
      proof.verifiedNoPoolsSupplyRatio = 0.9;
      if (remainder === "uncatalogued-chain") {
        proof.unknownSupplyUsd = 1_000_000;
        proof.unknownSupplyRatio = 0.1;
        proof.unknownChains = ["non-census-chain"];
      } else if (remainder === "unsupported-chain") {
        proof.providerInaccessibleSupplyUsd = 1_000_000;
        proof.providerInaccessibleSupplyRatio = 0.1;
      } else if (remainder === "missing-proof") {
        delete draft.dexDeploymentSupplyCoverageById.alpha;
      } else {
        proof.totalSupplyUsd = 9_000_000;
        proof.verifiedNoPoolsSupplyRatio = 1;
      }
      const fixed = rebuildFixed(draft);
      const pipeline = buildSafetyScoreV9Candidate({
        fixedInput: fixed,
        extension: baselineExtension(fixed),
        publishedAtSec: AS_OF_SEC,
      });
      const evaluated = pipeline.evaluatedSet.assets[0]!;
      expect(pipeline.compiledFacts.assets[0]!.exitStatus.observationState).toBe("bounded-unknown");
      const covered = remainder === "uncatalogued-chain" || remainder === "unsupported-chain";
      expect(evaluated.exit.score).toBe((covered ? 0.1 : 1) *
        V9_CANDIDATE_POLICY_V1.policy.semantic.unknownQuality.exit.U);
      expect(pipeline.compiledFacts.assets[0]!.exitCoverage?.verifiedNoPoolsSupplyShare)
        .toBe(covered ? 0.9 : undefined);
      expect(evaluated.exit.primaryRouteKey).toBeNull();
      expect(evaluated.exit.limitedEvidenceCauses).toEqual(["U"]);
      expect(evaluated.exit.reasons).not.toContain("no-viable-exit-path");
      expect(evaluated.scoreInput.pillars.exit.reasons.every((reason) =>
        reason.responsibility !== "measured-adverse")).toBe(true);
    },
  );
});

// VER-007: a non-null review currently makes positive circulating supply known even
// though none of that supply is selected, unknown, or unreviewed.
describe("VERITAS finding VER-007: nonconserving supply review is accepted as known", () => {
  it("rejects a positive-supply review whose accounting shares sum to zero", () => {
    const fixedInput = exactFixedInput();
    const extension = baselineExtension(fixedInput);
    extension.assets[0]!.supplyReview = {
      selectedBridgeRoutes: [],
      selectedRouteSupplyShare: 0,
      unknownRouteSupplyShare: 0,
      unreviewedRouteSupplyShare: 0,
      failureDomains: [],
    };

    const normalized = normalizeFixedInput(fixedInput);
    const materialized = materializeSafetyScoreV9FactSetExtension(normalized, extension);
    const result = compileSafetyScoreV9FactSetWithIsolationFromValidatedExtension(normalized, materialized);

    expect(result.quarantines).toEqual([
      { assetId: "alpha", code: "fact-build-failed", message: expect.any(String) },
    ]);
  });
});

// Producer rows must pass live-reserve admission before entering fixed input.
describe("VERITAS finding VER-008: aggregate reserve weights above 100%", () => {
  it("accepts 100% and rejects distinct exposures totaling 120%", () => {
    const reserves: ReserveSlice[] = [
      {
        name: "Custodied cash A",
        pct: 60,
        risk: "very-low",
        assetClass: "cash",
        issuerOrObligor: "issuer:a",
        riskFactors: ["custody", "counterparty"],
        liquidityHorizon: "immediate",
        maturityDaysMax: 0,
      },
      {
        name: "Custodied cash B",
        pct: 60,
        risk: "very-low",
        assetClass: "cash",
        issuerOrObligor: "issuer:b",
        riskFactors: ["custody", "counterparty"],
        liquidityHorizon: "immediate",
        maturityDaysMax: 0,
      },
    ];
    const row = {
      stablecoin_id: "iusd-infinifi",
      fetched_at: AS_OF_SEC,
      source: "infinifi",
      metadata: "{}",
      warnings: null,
      warning_count: 0,
      adapter_source_model: "dynamic-mix",
      adapter_evidence_class: "independent",
    };
    const controlReserves = reserves.map((reserve) => ({ ...reserve, pct: 50 }));
    const accepted = parseReserveCompositionRow({ ...row, slices: JSON.stringify(controlReserves) }, null);
    expect(accepted.issue).toBeNull();
    expect(accepted.record?.slices).toEqual(controlReserves);
    const control = exactFixedInput(accepted.record!.slices);
    const facts = compileSafetyScoreV9FactSetFromNormalizedInput(normalizeFixedInput(control), baselineExtension(control));
    expect(facts.assets[0]!.reserveExposures.map((exposure) => exposure.weight)).toEqual([0.5, 0.5]);
    const rejected = parseReserveCompositionRow({ ...row, slices: JSON.stringify(reserves) }, null);
    expect(rejected.record).toBeNull();
    expect(rejected.issue?.code).toBe("invalid-sum");
  });
});

// VER-009: oracle review is required for this archetype and the evaluator emits the
// missing-profile reason, while the policy currently authorizes it only for CDPs.
describe("VERITAS finding VER-009: oracle reasons can escape their archetype allowlist", () => {
  it("keeps every emitted reason compatible with the evaluated asset archetype", () => {
    const facts: V9EconomicControlAssetFacts = {
      assetId: "veritas-synthetic",
      archetype: "synthetic-delta-neutral",
      controlStatus: notApplicableStatus("v9.control.inventory"),
      controls: [],
      supply: {
        status: requiredStatus("known", "v9.supply.current"),
        selectedBridgeRoutes: [
          {
            deploymentRouteKey: "ethereum:native",
            supplyUsd: 10_000_000,
            supplyShare: 1,
            reviewState: "selected-reviewed",
          },
        ],
        selectedRouteSupplyShare: 1,
        unknownRouteSupplyShare: 0,
        unreviewedRouteSupplyShare: 0,
      },
    };
    const result = evaluateV9EconomicControl({
      policy: V9_CANDIDATE_POLICY_V1,
      facts,
      mint: {
        status: notApplicableStatus("v9.control.mint-review"),
        controlKey: null,
        reconciliation: "not-applicable",
        supervision: "unknown",
        upgrade: { state: "not-applicable", controlKey: null },
      },
      oracle: {
        status: requiredStatus("missing", "v9.control.oracle-review"),
        tier: null,
        branches: [],
      },
      bridge: {
        status: notApplicableStatus("v9.control.bridge-review"),
        routes: [],
      },
    });

    expect(result.reasons).toContainEqual(expect.objectContaining({ code: "missing-oracle-profile" }));
    for (const emitted of result.reasons) {
      const registration = V9_CANDIDATE_POLICY_V1.policy.reasonRegistry.find((entry) => entry.code === emitted.code)!;
      expect(
        registration.archetypes.includes("*") ||
          registration.archetypes.some((archetype) => archetype === facts.archetype),
        `${emitted.code} is not authorized for ${facts.archetype}`,
      ).toBe(true);
    }
  });
});

// VER-012 (folded in from safety-score-v9-veritas-bounded-gap-repro.test.ts).
// VER-012: ordinary missing access reviews compile with the evidence-owned
// `missing-pillar-evidence` reason even though the facts are control-owned.
// This is a work-queue binding defect; Access does not enter the score pillars.
describe("VERITAS finding VER-012: access gaps violate their reason owner contract", () => {
  it("keeps every ordinary access gap bound to a reason with the same owner", () => {
    const fixedInput = createReportCardsFixedInput(miniCapture.draft);
    const metaById = new Map<string, V9ExtensionRegistryMeta>(
      fixedInput.activeAssetIds.map((assetId) => [assetId, { id: assetId, mechanismArchetype: "fiat-cash" }]),
    );
    const extension = buildSafetyScoreV9BaselineExtensionFromNormalizedInput(fixedInput, {
      metaById,
      registryFingerprint: fixedInput.registryFingerprint,
    });
    const compiled = compileSafetyScoreV9FactSetFromNormalizedInput(fixedInput, extension);
    const evaluated = evaluateV9FactSet(compiled, V9_CANDIDATE_POLICY_V1);

    // The deliberately sparse baseline extension can now be NR for unrelated
    // producer-owned exit evidence. Access review gaps themselves must remain
    // non-withholding and bound to the control owner.
    expect(
      evaluated.assets.every((asset) =>
        asset.trace.nrReasons.every((reason) => reason.code !== "missing-access-review"),
      ),
    ).toBe(true);

    const accessGaps = compiled.assets.flatMap((asset) =>
      asset.gaps.flatMap((gap) =>
        gap.path.kind === "local-component" && gap.path.componentKey.startsWith("access:") ? [gap] : [],
      ),
    );
    expect(accessGaps.length).toBeGreaterThan(0);
    for (const gap of accessGaps) {
      const reason = V9_CANDIDATE_POLICY_V1.policy.reasonRegistry.find((entry) => entry.code === gap.reasonCode)!;
      const componentKey = gap.path.kind === "local-component" ? gap.path.componentKey : gap.path.kind;
      expect(reason.ownerDomain, `${gap.reasonCode} is misbound at ${componentKey}`).toBe(gap.ownerDomain);
    }
  });
});

// VER-011 (folded in from veritas-ver-011-v9-producer-capability-identity.test.ts).
// VER-011: documented-terms freshness can change without changing candidate capability identity.
{
  // One day past the newest reviewed registry date, so the baseline extension's
  // "review is later than the scoring clock" guard stays untripped without a
  // hand-pinned literal.
  const VER_011_CLOCK_SEC = v9TestClockSec();
  const ASSET_ID = "alpha";

  function ver011FixedInput() {
    return makeV9FixedInput({
      assetId: ASSET_ID,
      clockSec: VER_011_CLOCK_SEC,
      sourceGeneration: "report-cards:fixture:ver-011",
      reserves: [],
      includeDexObservations: false,
      includeDexCoverage: false,
      dexOverrides: {
        liquidityScore: 0,
        concentrationHhi: null,
        poolCount: 0,
        chainCount: 0,
        coverageClass: "unobserved",
        coverageConfidence: 0,
        liquidityEvidenceClass: "unobserved",
        hasMeasuredLiquidityEvidence: false,
        effectiveTvlUsd: 0,
        balanceMeasuredTvlUsd: 0,
        organicMeasuredTvlUsd: 0,
      },
      chainSupplyByChain: {
        ethereum: {
          current: 1,
          circulatingPrevDay: 1,
          circulatingPrevWeek: 1,
          circulatingPrevMonth: 1,
        },
      },
    });
  }

  describe("VERITAS finding VER-011: documented-terms freshness is capability-bound", () => {
    it("changes producer capability and candidate identities with the freshness policy", () => {
      const fixedInput = ver011FixedInput();
      const beforeExtension = buildSafetyScoreV9BaselineExtension(fixedInput, {
        metaById: new Map([[ASSET_ID, { id: ASSET_ID, mechanismArchetype: "fiat-cash" }]]),
      });
      const afterExtension = structuredClone(beforeExtension);
      afterExtension.routeFreshness.documentedTermsMaxAgeSec += 1;

      const before = buildSafetyScoreV9Candidate({
        fixedInput,
        extension: beforeExtension,
        publishedAtSec: VER_011_CLOCK_SEC + 1,
      });
      const after = buildSafetyScoreV9Candidate({
        fixedInput,
        extension: afterExtension,
        publishedAtSec: VER_011_CLOCK_SEC + 1,
      });

      expect(after.extension.routeFreshness.documentedTermsMaxAgeSec).toBe(
        before.extension.routeFreshness.documentedTermsMaxAgeSec + 1,
      );
      expect(after.producerCapabilityDigest).not.toBe(before.producerCapabilityDigest);
      expect(after.candidate.candidateId).not.toBe(before.candidate.candidateId);
    });
  });
}

// VERITAS-II (folded in from veritas-2-mechanism-overlay-expiry-repro.test.ts).
{
type MechanismMeta = Pick<StablecoinMeta, "id" | "reserves" | "reserveReview" | "custodyProfile" | "proofOfReserves">;

describe("VERITAS-II finding: mechanism overlays do not expire after twelve months", () => {
  it("re-bounds USDC components after its 2026-07-15 review expires", () => {
    const fixedInput = {
      clockSec: Date.UTC(2027, 6, 16) / 1_000,
      liveReserveMap: { "usdc-circle": [{ pct: 100 }] },
      liveReserveProvenanceMap: {},
    } as unknown as ReportCardsFixedInput;
    const meta = { id: "usdc-circle" } as MechanismMeta;

    const review = buildSafetyScoreV9MechanismReview(fixedInput, meta, "fiat-cash");
    if (review?.archetype !== "fiat-cash") throw new Error("expected the USDC fiat-cash review");

    expect(review.claimAndSegregation.status.observationState).toBe("bounded-unknown");
    expect(review.claimAndSegregation.quality).toBeNull();
    expect(review.custodyContinuity.status.observationState).toBe("bounded-unknown");
    expect(review.custodyContinuity.quality).toBeNull();
  });
});
}

const CLOCK_SEC = Date.UTC(2026, 9, 1) / 1_000;
const REVIEWED_ROWS: ReserveSlice[] = [
  {
    sourceKey: "fixture:offchain-capital", name: "Pooled credit", pct: 80, risk: "medium",
    assetClass: "private-credit", issuerOrObligor: "Reinsurer",
    riskFactors: ["credit", "liquidity"], liquidityHorizon: "over-seven-days",
  },
  {
    sourceKey: "fixture:token:beta", name: "Pooled Beta", pct: 20, risk: "low",
    assetClass: "stablecoin", issuerOrObligor: "Beta issuer", coinId: "beta", depType: "collateral",
    riskFactors: ["counterparty"], liquidityHorizon: "immediate",
  },
];
const LIVE_ROWS: ReserveSlice[] = [
  { sourceKey: "fixture:offchain-capital", name: "Current credit", pct: 35, risk: "medium" },
  { sourceKey: "fixture:token:beta", name: "Current Beta", pct: 65, risk: "low" },
];

function classificationMeta(): V9ExtensionRegistryMeta {
  return {
    id: "alpha", mechanismArchetype: "fiat-cash", launchDate: "2020-01-01",
    reserves: structuredClone(REVIEWED_ROWS),
    reserveReview: {
      reviewedAt: "2026-09-30", reviewer: "fixture", confidence: "manual-review",
      sources: [{ label: "Pooled protocol holdings", url: "https://example.com/reserves" }],
      rationale: "Class identities reviewed; holder attribution unavailable.",
      compositionBasis: "Unattributed pooled holdings.",
      compositionAsOf: "2026-09-30", scope: "classification-only",
      knownUnknownExposure: "No liability attribution.",
      knownUnknownExposurePct: 100,
      nonLinkDispositions: REVIEWED_ROWS.map((row, reserveIndex) => ({
        reserveIndex, reserveName: row.name, pct: row.pct,
        disposition: "insufficient-evidence",
        rationale: "No token-specific dependency weight.",
      })),
    },
  };
}

function compiledFixture(
  meta: V9ExtensionRegistryMeta,
  liveRows: ReserveSlice[],
  clockSec = CLOCK_SEC,
  liveFallbackAllowed = false,
) {
  const base = makeV9TwoAssetFixedInput({ clockSec });
  const {
    schemaVersion: _schemaVersion, dexPayloadFingerprint: _dexPayloadFingerprint,
    redemptionPayloadFingerprint: _redemptionPayloadFingerprint, registryFingerprint: _registryFingerprint,
    inputMethodologyVersions: _inputMethodologyVersions, baseInputGenerationId: _baseInputGenerationId,
    ...draft
  } = base;
  const fixed = createReportCardsFixedInput({
    ...draft, liveReserveMap: { ...base.liveReserveMap, alpha: liveRows },
    ...(liveFallbackAllowed ? { liveToFallbackCoins: ["alpha"] } : {}),
  });
  const extension = buildSafetyScoreV9BaselineExtension(fixed, {
    metaById: new Map([
      ["alpha", meta],
      ["beta", { id: "beta", mechanismArchetype: "fiat-cash", launchDate: "2020-01-01" }],
    ]),
  });
  return compileSafetyScoreV9FactSetFromFixedInput(fixed, extension)
    .assets.find((asset) => asset.assetId === "alpha")!;
}

describe("classification-qualified reserve reviews", () => {
  it("resolves keyed class facts without reviving pooled links or replacing live weights", () => {
    const meta = classificationMeta();
    const live = LIVE_ROWS.map((row) => row.sourceKey === "fixture:token:beta"
      ? { ...row, coinId: "beta", depType: "collateral" as const }
      : row);
    const asset = compiledFixture(meta, live);
    expect(asset.reserveExposures.find((row) => row.name === "Current credit")).toMatchObject({
      assetClass: "private-credit", issuerOrObligorKey: "Reinsurer", weight: 0.35,
      riskFactors: ["credit", "liquidity"], liquidityHorizon: "over-seven-days",
      status: { observationState: "known" }, trackedAssetId: null,
    });
    expect(asset.reserveExposures.find((row) => row.name === "Current Beta")).toMatchObject({
      assetClass: "stablecoin", issuerOrObligorKey: "Beta issuer", weight: 0.65,
      status: { observationState: "known" }, trackedAssetId: null,
    });
    expect(asset.dependencies).toMatchObject({
      source: "live-unmapped", mappedLiveReserveWeight: 0, edges: [],
      rejectionReasons: [{ sliceIndex: 0, reason: "non-link" }, { sliceIndex: 1, reason: "non-link" }],
    });
    for (const exposure of asset.reserveExposures) {
      expect(exposure.factorStatuses?.assetClass).toMatchObject({ observationState: "known", gapIds: [] });
    }

    // Classification-only rows never become fallback composition.
    const withoutLive = compiledFixture(meta, []);
    expect(withoutLive.reserveExposures).toEqual([]);
    expect(withoutLive.reserveStatus.observationState).toBe("missing");
    expect(withoutLive.gaps).toContainEqual(expect.objectContaining({ reasonCode: "missing-reserve-composition" }));
    expect(withoutLive.dependencies.edges).toEqual([]);
  });

  it("does not infer attribution from a reviewed coin id even without a non-link disposition", () => {
    const meta = classificationMeta();
    delete meta.reserveReview!.nonLinkDispositions;
    const asset = compiledFixture(meta, LIVE_ROWS);
    expect(asset.reserveExposures.find((row) => row.name === "Current Beta")).toMatchObject({
      assetClass: "stablecoin", issuerOrObligorKey: "Beta issuer", trackedAssetId: null, weight: 0.65,
    });
    expect(asset.dependencies).toMatchObject({ edges: [], mappedLiveReserveWeight: 0 });
  });

  it.each([
    "missing-live-key", "missing-reviewed-key", "mismatched-key", "duplicate-live-key",
    "duplicate-reviewed-key", "expired-review", "unknown-confidence", "future-review", "unkeyed-zero-metadata",
  ] as const)("rejects unmatched metadata: %s", (failure) => {
    const meta = classificationMeta();
    meta.reserves = [structuredClone(REVIEWED_ROWS[1]!)];
    delete meta.reserveReview!.nonLinkDispositions;
    const live: ReserveSlice[] = [{ ...LIVE_ROWS[1]!, name: "Pooled Beta", pct: 100 }];
    if (failure === "unkeyed-zero-metadata") {
      meta.reserveReview!.scope = "full-composition";
      meta.reserves[0]!.pct = 0;
      delete live[0]!.sourceKey;
    }
    if (failure === "missing-live-key") delete live[0]!.sourceKey;
    if (failure === "missing-reviewed-key") delete meta.reserves[0]!.sourceKey;
    if (failure === "mismatched-key") live[0]!.sourceKey = "fixture:token:other";
    if (failure === "duplicate-live-key") {
      live[0]!.pct = 50;
      live.push({ ...live[0]!, name: "Duplicate live Beta" });
    }
    if (failure === "duplicate-reviewed-key") meta.reserves.push({ ...meta.reserves[0]!, name: "Duplicate reviewed Beta" });
    if (failure === "expired-review") meta.reserveReview!.reviewedAt = "2025-09-30";
    if (failure === "unknown-confidence") meta.reserveReview!.confidence = "unknown";
    if (failure === "future-review") meta.reserveReview!.reviewedAt = "2026-10-02";
    const classifications = buildReviewedReserveClassifications(live, meta, CLOCK_SEC);
    expect(classifications).toEqual([expect.objectContaining({
      assetClass: null, issuerOrObligorKey: null, trackedAssetId: null,
    })]);
    const mapping = dependencyReserveSlices(live, meta, CLOCK_SEC);
    expect(deriveEffectiveDependencySet(meta, {
      liveReserveSlices: mapping.slices, rejectionReasons: mapping.rejectionReasons,
    }).dependencies).toEqual([]);
  });

  it("admits a keyed classification at the 365-day boundary without refreshing composition", () => {
    const meta = classificationMeta();
    meta.reserveReview!.reviewedAt = "2025-10-01";
    meta.reserveReview!.compositionAsOf = "2025-10-01";
    const asset = compiledFixture(meta, LIVE_ROWS);
    expect(asset.reserveExposures.find((row) => row.name === "Current credit")).toMatchObject({
      assetClass: "private-credit", issuerOrObligorKey: "Reinsurer", weight: 0.35,
      status: { observationState: "known" },
    });
    const withoutLive = compiledFixture(meta, []);
    expect(withoutLive.reserveStatus.observationState).toBe("missing");
    expect(withoutLive.dependencies.edges).toEqual([]);
  });

  it("admits the frozen September USDY LLC holdings without attributing the excluded BVI/timing tail", () => {
    const meta = { ...septemberUsdy, id: "alpha" };
    const usdyClockSec = Date.UTC(2026, 9, 2) / 1_000;
    const asset = compiledFixture(meta, [], usdyClockSec, true);
    const tail = 5.9490355116630695 / 100;
    expect(asset.reserveExposures.reduce((sum, row) => sum + row.weight, 0)).toBeCloseTo(1 - tail, 12);
    expect(asset.reserveResiduals.reduce((sum, row) => sum + row.weight, 0)).toBeCloseTo(tail, 12);
    expect(asset.reserveExposures.some(row => row.name.includes("BVI"))).toBe(false);
    expect(asset.reserveResiduals.every(row => row.status.gapIds.length === 1)).toBe(true);
    expect(asset.dependencies.edges).toEqual([]);
    for (const identified of meta.reserves!.filter(row => !row.name.includes("BVI"))) {
      expect(asset.reserveExposures.find(row => row.name === identified.name)!.weight)
        .toBeCloseTo(identified.pct / 100, 12);
    }
  });

  it("never promotes Alto DUSD's selected-slice evidence into an unobserved whole reserve book", () => {
    const meta = { ...dusdCoin, ...dusdReserveEnvelope, id: "alpha" } as unknown as V9ExtensionRegistryMeta;
    const asset = compiledFixture(meta, []);
    expect(asset.reserveExposures).toEqual([]);
    expect(asset.reserveStatus.observationState).toBe("missing");
    expect(asset.dependencies.edges).toEqual([]);
  });
});

const ASSET = "usdc-circle";
const QUARANTINE_CLOCK_SEC = Date.UTC(2026, 6, 13) / 1000;
const MESSAGE = "The redemption row consumed reserve evidence whose source freshness is not scoring-eligible.";

type QuarantineEntry = PipelineGapByAssetId[string][number];

function quarantineEntry(reason: RedemptionReserveQuarantineReason = "freshness-unverified"): QuarantineEntry {
  const original = makeV9FixedInput({ assetId: ASSET, clockSec: QUARANTINE_CLOCK_SEC });
  return captureRedemptionReserveQuarantine({
    assetId: ASSET, redemptionGenerationId: original.redemptionGenerationId,
    routeFamily: getRedemptionBackstopConfig(ASSET)!.routeFamily, reason, clockSec: original.clockSec,
  });
}

function compile(quarantined: boolean, entry: QuarantineEntry = quarantineEntry()) {
  const original = makeV9FixedInput({ assetId: ASSET, clockSec: QUARANTINE_CLOCK_SEC });
  const fixed = normalizeFixedInput({
    ...original, baseInputGenerationId: undefined,
    ...(quarantined ? { pipelineGapByAssetId: { [ASSET]: [entry] } } : {}),
  });
  const compiled = compileSafetyScoreV9FactSetFromFixedInput(fixed, makeV9Extension({
    assetId: ASSET, clockSec: fixed.clockSec, registryFingerprint: fixed.registryFingerprint,
  }));
  return { compiled, quarantine: entry };
}

function resolve(entry: QuarantineEntry, authoredClassifications?: readonly V9EvidenceGapClassification[]) {
  return resolveRedemptionReserveQuarantineCause({
    assetId: ASSET, scope: entry.verdict.scope, asOfSec: QUARANTINE_CLOCK_SEC, captured: entry, authoredClassifications,
  });
}

function authoredCapacityProof(scope: V9EvidenceCauseScope, overrides: Record<string, unknown> = {}) {
  return {
    id: "fixture-redemption-capacity-nondisclosure",
    assetId: ASSET,
    scope,
    cause: "C",
    assertion: "researched-nondisclosure",
    reviewedAt: "2026-07-12T00:00:00Z",
    reviewer: "fixture-reviewer",
    rationale: "The issuer publishes holder terms but no funded same-notional redemption capacity.",
    searchedSurfaces: ["https://issuer.example/redemption-terms"],
    sources: [{
      url: "https://issuer.example/redemption-terms",
      observedAt: "2026-07-11T00:00:00Z",
      datumAsOf: "2026-07-11",
      location: "Redemption flow",
      excerpt: "Issuer redemption is available through the issuer portal.",
      assertion: "No funded same-notional capacity or queue depth is published.",
    }],
    ...overrides,
  } as V9EvidenceGapClassification;
}

describe("redemption rows quarantined for inadmissible consumed reserve evidence", () => {
  it("keeps a producer-failed redemption rail instead of reading the withheld row as an absent route", () => {
    // A documented channel without a captured row remains diagnostic, not absent.
    // Only the consumed-reserve quarantine may attribute its capacity gap to A.
    const baseline = compile(false).compiled.assets[0]!;
    const baselineRoute = baseline.exitRoutes.find((route) => route.lane === "redemption")!;
    expect(baselineRoute).toMatchObject({ coverageClass: "diagnostic", scoreEligible: false, capacityCurve: [] });
    const baselineGap = baseline.gaps.find((gap) => baselineRoute.factorStatuses.capacity!.gapIds.includes(gap.gapId))!;
    expect(baselineGap).toMatchObject({ responsibility: "unresearched", causeProof: { cause: "U" } });

    const { compiled, quarantine } = compile(true);
    const asset = compiled.assets[0]!;
    const route = asset.exitRoutes.find((candidate) => candidate.lane === "redemption")!;
    expect(route).toMatchObject({ coverageClass: "diagnostic", scoreEligible: false, capacityCurve: [] });
    expect(route.status.observationState).toBe("missing");
    const gap = asset.gaps.find((candidate) => route.factorStatuses.capacity!.gapIds.includes(candidate.gapId))!;
    expect(gap).toMatchObject({
      responsibility: "producer-failed",
      causeProof: { cause: "A", producerState: "producer-failed", rejectionCode: "redemption-reserve-input-freshness-unverified" },
    });
    expect(asset.evidence.find((row) => row.evidenceId === quarantine.evidence.evidenceId)).toEqual(quarantine.evidence);

    const evaluated = evaluateV9FactSet(compiled, V9_CANDIDATE_POLICY_V1).assets[0]!;
    expect(evaluated.exit.causeGapIds).toContain(gap.gapId);
  });

  it("keeps the captured producer failure and its machine-readable reason when no proof is authored", () => {
    const quarantine = quarantineEntry();
    expect(resolve(quarantine)).toEqual({
      causeProof: quarantine.verdict.proof,
      responsibility: "producer-failed",
      evidenceReferences: [quarantine.evidence],
      message: MESSAGE,
    });
    expect(resolve(quarantine, []).causeProof).toEqual(quarantine.verdict.proof);
  });

  it("moves the rail to the issuer cause only with a current authored C proof for the same datum", () => {
    const quarantine = quarantineEntry();
    const resolved = resolve(quarantine, [authoredCapacityProof(quarantine.verdict.scope)]);
    expect(resolved.causeProof).toMatchObject({
      cause: "C", classificationId: "fixture-redemption-capacity-nondisclosure",
      assertion: "researched-nondisclosure", reviewedAt: "2026-07-12T00:00:00Z",
    });
    expect(resolved.responsibility).toBe("issuer-undisclosed");
    // The producer rejection reason survives the reclassification.
    expect(resolved.message).toBe(MESSAGE);
    expect(resolved.diagnostics).toBeUndefined();
    expect(resolved.evidenceReferences.map((reference) => reference.disposition)).toEqual(["rejected", "published"]);

    // The authored proof binds its own evidence bytes and admits the withheld read.
    const gap = createV9FactGapV3({
      gapId: `${ASSET}:gap:route:${quarantine.verdict.scope.routeKey}:capacity`,
      reasonCode: "missing-runtime-route-evidence", ownerDomain: "exit", policyRuleId: "v9.exit.same-notional-route",
      observationState: "missing", responsibility: resolved.responsibility,
      path: { kind: "optional-exit", routeKey: quarantine.verdict.scope.routeKey! },
      message: resolved.message, evidenceRefIds: resolved.evidenceReferences.map((reference) => reference.evidenceId),
      causeScope: quarantine.verdict.scope, causeProof: resolved.causeProof,
    });
    expect(findV9CauseEvidenceBindingIssues({
      assetId: ASSET, gaps: [gap], evidence: [...resolved.evidenceReferences],
    })).toEqual([]);
  });

  it("keeps the producer failure for a superseded live-reserve configuration even with a C proof", () => {
    const quarantine = quarantineEntry("config-mismatch");
    const resolved = resolve(quarantine, [authoredCapacityProof(quarantine.verdict.scope)]);
    expect(resolved.causeProof).toEqual(quarantine.verdict.proof);
    expect(resolved.responsibility).toBe("producer-failed");
  });

  it("retains an expired authored C proof as stale without reverting to A", () => {
    const quarantine = quarantineEntry();
    const resolved = resolve(quarantine, [authoredCapacityProof(quarantine.verdict.scope, {
      reviewedAt: "2025-06-01T00:00:00Z",
      sources: [{ url: "https://issuer.example/redemption-terms", observedAt: "2025-05-30T00:00:00Z",
        datumAsOf: "2025-05-30", location: "Redemption flow", excerpt: "Issuer redemption is available.",
        assertion: "No funded same-notional capacity or queue depth is published." }],
    })]);
    expect(resolved.causeProof).toMatchObject({ cause: "C", reviewedAt: "2025-06-01T00:00:00Z" });
    expect(resolved.responsibility).toBe("issuer-undisclosed");
    expect(resolved.message).toBe(MESSAGE);
    expect(resolved.diagnostics).toBeUndefined();
    expect(resolved.evidenceReferences[1]).toMatchObject({
      disposition: "published", freshness: { state: "stale" },
    });
  });

  it.each([
    {
      name: "a future-dated review",
      classification: (scope: V9EvidenceCauseScope) => authoredCapacityProof(scope, { reviewedAt: "2026-07-14T00:00:00Z" }),
      diagnostic: true,
    },
    {
      name: "a source dated after its review",
      classification: (scope: V9EvidenceCauseScope) => authoredCapacityProof(scope, {
        sources: [{ url: "https://issuer.example/redemption-terms", observedAt: "2026-07-13T00:00:00Z",
          datumAsOf: "2026-07-11", location: "Redemption flow", excerpt: "Issuer redemption is available.",
          assertion: "No funded same-notional capacity or queue depth is published." }],
      }),
      diagnostic: false,
    },
    {
      name: "another datum's proof",
      classification: (scope: V9EvidenceCauseScope) => authoredCapacityProof({ ...scope, factorKey: "cost", requiredDatum: "cost" }),
      diagnostic: false,
    },
    {
      name: "a public-data classification",
      classification: (scope: V9EvidenceCauseScope) => ({
        id: "fixture-redemption-capacity-public", assetId: ASSET, scope, cause: "B",
        assertion: "required-data-public", reviewedAt: "2026-07-12T00:00:00Z", reviewer: "fixture-reviewer",
        sources: [{ url: "https://issuer.example/redemption-terms", observedAt: "2026-07-11T00:00:00Z",
          datumAsOf: "2026-07-11", location: "Redemption flow", excerpt: "Issuer redemption is available.",
          assertion: "The exact capacity datum is public." }],
      } as unknown as V9EvidenceGapClassification),
      diagnostic: false,
    },
  ])("keeps the captured A proof and reason for $name", ({ classification, diagnostic }) => {
    const quarantine = quarantineEntry();
    const resolved = resolve(quarantine, [classification(quarantine.verdict.scope)]);
    expect(resolved.causeProof).toEqual(quarantine.verdict.proof);
    expect(resolved.responsibility).toBe("producer-failed");
    expect(resolved.message).toBe(MESSAGE);
    expect(resolved.evidenceReferences).toEqual([quarantine.evidence]);
    if (diagnostic) {
      expect(resolved.diagnostics).toContainEqual(expect.objectContaining({
        code: "cause-proof-conversion-failed", scope: quarantine.verdict.scope,
      }));
    } else {
      expect(resolved.diagnostics).toBeUndefined();
    }
  });

  it("refuses to resolve a quarantine against another asset or datum", () => {
    const quarantine = quarantineEntry();
    expect(() => resolveRedemptionReserveQuarantineCause({
      assetId: "usdt-tether", scope: quarantine.verdict.scope, asOfSec: QUARANTINE_CLOCK_SEC, captured: quarantine,
    })).toThrow("Redemption reserve quarantine verdict does not match its exact asset datum for usdt-tether");
    const otherScope = { ...quarantine.verdict.scope, factorKey: "cost", requiredDatum: "cost" as const };
    expect(() => resolveRedemptionReserveQuarantineCause({
      assetId: ASSET, scope: otherScope, asOfSec: QUARANTINE_CLOCK_SEC, captured: quarantine,
    })).toThrow(`Redemption reserve quarantine verdict does not match its exact asset datum for ${ASSET}`);
  });

  it("keeps the producer failure when authored classifications conflict for the same datum", () => {
    const quarantine = quarantineEntry();
    const resolved = resolve(quarantine, [
      authoredCapacityProof(quarantine.verdict.scope),
      authoredCapacityProof(quarantine.verdict.scope, { id: "fixture-conflicting-capacity" }),
    ]);
    expect(resolved.causeProof).toEqual(quarantine.verdict.proof);
    expect(resolved.responsibility).toBe("producer-failed");
    expect(resolved.diagnostics).toEqual([expect.objectContaining({ code: "cause-proof-conversion-failed" })]);
  });
});
