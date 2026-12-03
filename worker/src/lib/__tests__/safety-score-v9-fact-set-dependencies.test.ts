import { describe, expect, it } from "vitest";
import { prepareDependency } from "../safety-score-v9/extension-dependencies";
import fraxMetaSource from "@shared/data/stablecoins/coins/frax-frax.json";
import fraxReserveSource from "@shared/data/stablecoins/domains/reserves/frax-frax.json";
import { evaluateV9FactSet } from "@shared/lib/safety-score-v9/evaluate-set";
import {
  V9_CANDIDATE_POLICY_V1,
} from "@shared/lib/safety-score-v9/policy";
import { buildSafetyScoreV9Candidate, type SafetyScoreV9CandidatePipelineResult } from "../safety-score-v9/candidate";
import {
  compileSafetyScoreV9FactSetFromFixedInput,
  compileSafetyScoreV9FactSetWithIsolationFromValidatedExtension,
  computeSafetyScoreV9ReserveExposureKey,
  materializeSafetyScoreV9FactSetExtension,
} from "../safety-score-v9/fact-set";
import {
  buildReviewedReserveClassifications,
  buildSafetyScoreV9BaselineExtension,
  type V9ExtensionRegistryMeta,
} from "../safety-score-v9/extension";
import { createReportCardsFixedInput } from "../../test-helpers/report-cards-fixed-input";
import {
  V9_EVALUATION_TEST_TIMEOUT_MS,
  makeV9FixedInput as exactFixedInput,
  makeV9ThreeAssetFixedInput as exactThreeAssetFixedInput,
  makeV9TwoAssetFixedInput as exactTwoAssetFixedInput,
  makeV9Extension as extension,
  v9ExtensionRoleEdge as extensionRoleEdge,
  makeV9RoleExtension as roleExtension,
  v9Status as status,
  makeV9CohortFixedInput,
  makeV9RoleExtension,
  makeV9TwoAssetFixedInput,
  v9Status,
  type V9ExtensionDependencyEdge,
} from "../../test-helpers/v9-fixed-input";
import lorenzoMeta from "@shared/data/stablecoins/coins/susd1plus-lorenzo.json";
import { ParentBackingInheritanceSchema } from "@shared/types/stablecoin-meta-primitives";
import type { AssetExtension, SafetyScoreV9FactSetExtensionV2 } from "../safety-score-v9/fact-set-schema";
import { createAssetBuildContext } from "../safety-score-v9/fact-set-context";
import { normalizeSafetyScoreV9CompilerInput } from "../safety-score-v9/native-input";
import { buildWrapperLocalFacts } from "../safety-score-v9/fact-set-wrapper";
import { normalizeFixedInput } from "../report-cards-fixed-input";
import { alphaMeta,  metaMap, rebuildFixed, type FixedInput } from "./safety-score-v9-fact-set.test-support";
import { SafetyScoreV9WrapperLocalReviewSchema } from "@shared/types/safety-score-v9-wrapper-local-review";
import wrapperLocalReviews from "@shared/data/safety-score-v9/wrapper-allocation-reviews-v1.json";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import type { SafetyScoreV9Card } from "@shared/types/safety-score-v9-public";
import {
  assessV9Publication,
  type V9PublicationInputHealth,
} from "../safety-score-v9/publication-assessment";

function draftFrom(base: ReturnType<typeof exactTwoAssetFixedInput>) {
  const {
    schemaVersion: _schemaVersion, dexPayloadFingerprint: _dexPayloadFingerprint,
    redemptionPayloadFingerprint: _redemptionPayloadFingerprint, registryFingerprint: _registryFingerprint,
    inputMethodologyVersions: _inputMethodologyVersions, baseInputGenerationId: _baseInputGenerationId,
    ...draft
  } = base;
  return draft;
}

function fiatCashMetadata() {
  return new Map<string, V9ExtensionRegistryMeta>(["alpha", "beta"].map((id) => [
    id, { id, mechanismArchetype: "fiat-cash", launchDate: "1970-01-01" },
  ]));
}

describe("Safety Score v9 exact base fact-set adapter — dependencies, roles and quarantine", { timeout: V9_EVALUATION_TEST_TIMEOUT_MS }, () => {
  it.each([28_799, 28_800, 28_801, 32_000])(
    "binds live dependencies to their own fetch clock at age %s without quarantining the graph",
    (alphaAgeSec) => {
      const base = exactTwoAssetFixedInput({ mapAlphaCollateral: true, clockSec: 40_000 });
      const fixed = createReportCardsFixedInput({
        ...draftFrom(base),
        liveReserveMap: {
          ...base.liveReserveMap,
          beta: [{ name: "Cash", pct: 100, risk: "very-low", assetClass: "cash",
            issuerOrObligor: "issuer:beta", riskFactors: ["custody", "counterparty"],
            liquidityHorizon: "immediate", maturityDaysMax: 0 }],
        },
        liveReserveProvenanceMap: {
          alpha: { source: "alpha-reserve-api", fetchedAt: 40_000 - alphaAgeSec },
          beta: { source: "beta-reserve-api", fetchedAt: 39_900 },
        },
      });
      const metaById = fiatCashMetadata();
      const profiled = buildSafetyScoreV9BaselineExtension(fixed, { metaById });
      expect(profiled.sources.liveReserves.observedAtSec).toBe(39_900);
      expect(prepareDependency(metaById.get("alpha")!, fixed.liveReserveMap.alpha, new Set(fixed.activeAssetIds), fixed.clockSec, fixed).dependency)
        .toEqual(profiled.assets.find((asset) => asset.assetId === "alpha")!.dependencies);
      const compiled = compileSafetyScoreV9FactSetFromFixedInput(fixed, profiled);
      const alpha = compiled.assets.find((asset) => asset.assetId === "alpha")!;
      const beta = compiled.assets.find((asset) => asset.assetId === "beta")!;
      const stale = alphaAgeSec > 28_800;
      const alphaEvidence = alpha.evidence.find((ref) => ref.evidenceId === "alpha:effective-dependencies")!;
      expect(alphaEvidence).toMatchObject({
        sourceId: "alpha-reserve-api", observedAtSec: 40_000 - alphaAgeSec,
        sourceGenerationId: profiled.sources.liveReserves.generationId,
        freshness: { state: stale ? "stale" : "current", ageSec: alphaAgeSec, maxAgeSec: 28_800 },
      });
      expect(alphaEvidence.contentSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(alpha.dependencies).toMatchObject({
        status: { observationState: stale ? "stale" : "known" },
        diagnostics: { graphState: "valid" },
        sourceGenerationId: profiled.sources.liveReserves.generationId,
        edges: [{ upstreamAssetId: "beta", weight: 0.5, evidenceRefIds: ["alpha:effective-dependencies"] }],
      });
      expect(beta.dependencies.status.observationState).toBe("known");
      expect(beta.evidence.find((ref) => ref.evidenceId === "beta:effective-dependencies")).toMatchObject({
        sourceId: "beta-reserve-api", observedAtSec: 39_900,
        sourceGenerationId: profiled.sources.liveReserves.generationId,
        freshness: { state: "current", ageSec: 100, maxAgeSec: 28_800 },
      });
      if (stale) {
        expect(alpha.gaps).toContainEqual(expect.objectContaining({
          gapId: "alpha:gap:effective-dependencies", observationState: "stale",
          reasonCode: "unreviewed-dependency-relationships", responsibility: "producer-failed",
          causeScope: expect.objectContaining({ componentKey: "effective-dependencies" }),
          causeProof: expect.objectContaining({
            cause: "A", producerState: "stale-producer", rejectionCode: "reserve-fetch-stale",
            sourceGenerationId: profiled.sources.liveReserves.generationId,
          }),
        }));
      } else {
        expect(alpha.dependencies.status.gapIds).toEqual([]);
      }
    },
  );

  it("retains live dependency identity without borrowing a sibling clock when asset provenance is absent", () => {
    const base = exactTwoAssetFixedInput({ mapAlphaCollateral: true });
    const fixed = createReportCardsFixedInput({
      ...draftFrom(base),
      liveReserveProvenanceMap: { beta: { source: "beta-reserve-api", fetchedAt: 9_900 } },
    });
    const metaById = fiatCashMetadata();
    const profiled = buildSafetyScoreV9BaselineExtension(fixed, { metaById });
    const alpha = compileSafetyScoreV9FactSetFromFixedInput(fixed, profiled)
      .assets.find((asset) => asset.assetId === "alpha")!;
    expect(alpha.dependencies).toMatchObject({
      status: { observationState: "missing", gapIds: ["alpha:gap:effective-dependencies"] },
      edges: [{ upstreamAssetId: "beta", weight: 0.5, evidenceRefIds: [] }],
    });
    expect(alpha.evidence.some((ref) => ref.evidenceId === "alpha:effective-dependencies")).toBe(false);
    expect(alpha.gaps).toContainEqual(expect.objectContaining({
      gapId: "alpha:gap:effective-dependencies", reasonCode: "unreviewed-dependency-relationships",
    }));
  });

  it("carries reviewed mechanism redemption into the exit evidence responsibility path", () => {
    const fixed = exactFixedInput();
    const profiled = extension();
    profiled.assets[0]!.mechanismExitFacts = [{
      factKey: "protocol-redemption",
      disposition: "supported",
      quality: "adequate",
    }];
    profiled.assets[0]!.routeReviews = [];
    profiled.assets[0]!.retainedRoutes = [];

    const compiled = compileSafetyScoreV9FactSetFromFixedInput(fixed, profiled);
    const asset = compiled.assets[0]!;
    expect(asset.mechanismExitFacts).toEqual([
      expect.objectContaining({
        factKey: "protocol-redemption",
        disposition: "supported",
        quality: "adequate",
      }),
    ]);

    const evaluated = evaluateV9FactSet(compiled, V9_CANDIDATE_POLICY_V1).assets[0]!;
    expect(evaluated.scoreInput.pillars.exit.reasons).toContainEqual(
      expect.objectContaining({
        code: "missing-runtime-route-evidence",
        path: "exit:mechanism-profile:protocol-redemption",
        responsibility: "integration-missing",
      }),
    );
    expect(evaluated.scoreInput.pillars.exit.reasons).not.toContainEqual(
      expect.objectContaining({ code: "no-viable-exit-path" }),
    );
  });

  it("defaults retained v2 route reviews without modeled confidence to low", () => {
    const fixed = exactFixedInput();
    const retained = structuredClone(extension());
    delete (retained.assets[0]!.routeReviews[0] as unknown as Record<string, unknown>).modelConfidence;

    const compiled = compileSafetyScoreV9FactSetFromFixedInput(fixed, retained);
    expect(compiled.assets[0]!.exitRoutes[0]).toMatchObject({ modelConfidence: "low" });
  });

  it("keeps three-hop exit roles diagnostic without changing downstream pillars", () => {
    const evaluateChain = (gammaCompletionRatio: number) => {
      const fixed = exactThreeAssetFixedInput(gammaCompletionRatio);
      const profiled = roleExtension(fixed, {
        alpha: [extensionRoleEdge("beta", "exit-dependency")],
        beta: [extensionRoleEdge("gamma", "exit-dependency")],
      });
      // This fixture tests local capacity and role diagnostics, not unavailable settlement.
      // Atomic execution still needs an independently bounded completion time.
      for (const asset of profiled.assets) {
        for (const review of asset.routeReviews) review.settlementSlaSec = 300;
      }
      const compiled = compileSafetyScoreV9FactSetFromFixedInput(fixed, profiled);
      const alphaEdge = compiled.assets.find((asset) => asset.assetId === "alpha")!.dependencies.edges[0]!;
      expect(alphaEdge).toMatchObject({
        edgeKey: "exit-dependency:mechanism:beta",
        economicRole: "exit-dependency",
        pathKind: "local-component",
      });
      expect(alphaEdge.evidenceRefIds).not.toHaveLength(0);
      return evaluateV9FactSet(compiled, V9_CANDIDATE_POLICY_V1);
    };

    const stronger = evaluateChain(0.8);
    const weaker = evaluateChain(0.05);
    const exitScore = (set: ReturnType<typeof evaluateChain>, assetId: string) =>
      set.assets.find((asset) => asset.assetId === assetId)!.scoreInput.pillars.exit.score!;

    expect(exitScore(weaker, "gamma")).toBeLessThan(exitScore(stronger, "gamma"));
    expect(exitScore(weaker, "beta")).toBe(exitScore(stronger, "beta"));
    expect(exitScore(weaker, "alpha")).toBe(exitScore(stronger, "alpha"));
    const strongerRole = stronger.assets.find((asset) => asset.assetId === "beta")!.dependencyInputs.roleInputs![0]!;
    const weakerRole = weaker.assets.find((asset) => asset.assetId === "beta")!.dependencyInputs.roleInputs![0]!;
    expect(weakerRole).toMatchObject({ role: "exit-dependency", upstreamAssetId: "gamma", inheritedDimensions: ["exit", "access"] });
    expect(weakerRole.score!).toBeLessThan(strongerRole.score!);

    const fixed = exactThreeAssetFixedInput(0.05);
    const withoutAddedRole = evaluateV9FactSet(
      compileSafetyScoreV9FactSetFromFixedInput(
        fixed,
        roleExtension(fixed, { alpha: [extensionRoleEdge("beta", "exit-dependency")] }),
      ),
      V9_CANDIDATE_POLICY_V1,
    );
    const withAddedRole = evaluateV9FactSet(
      compileSafetyScoreV9FactSetFromFixedInput(
        fixed,
        roleExtension(fixed, {
          alpha: [
            extensionRoleEdge("beta", "exit-dependency"),
            extensionRoleEdge("gamma", "exit-dependency"),
          ],
        }),
      ),
      V9_CANDIDATE_POLICY_V1,
    );
    expect(exitScore(withAddedRole, "alpha")).toBe(exitScore(withoutAddedRole, "alpha"));
    expect(withAddedRole.assets.find((asset) => asset.assetId === "alpha")!.dependencyInputs.roleInputs!
      .map((role) => role.upstreamAssetId).sort()).toEqual(["beta", "gamma"]);
  });

  it("retains direct oracle role diagnostics without propagating them into downstream pillars", () => {
    const evaluateOracleChain = (tier: "redundant-with-failover" | "single-source-or-laggy") => {
      const fixed = exactThreeAssetFixedInput();
      const profiled = roleExtension(fixed, {
        alpha: [extensionRoleEdge("beta", "oracle-nav")],
        beta: [extensionRoleEdge("gamma", "oracle-nav")],
      });
      const gamma = profiled.assets.find((asset) => asset.assetId === "gamma")!;
      gamma.economicControlReview = {
        ...gamma.economicControlReview!,
        oracle: {
          status: status("known", "v9.control.oracle-review"),
          tier,
          branches: [],
        },
      };
      return evaluateV9FactSet(
        compileSafetyScoreV9FactSetFromFixedInput(fixed, profiled),
        V9_CANDIDATE_POLICY_V1,
      );
    };
    const stronger = evaluateOracleChain("redundant-with-failover");
    const weaker = evaluateOracleChain("single-source-or-laggy");
    const controlScore = (set: ReturnType<typeof evaluateOracleChain>, assetId: string) =>
      set.assets.find((asset) => asset.assetId === assetId)!.scoreInput.pillars.control.score!;

    expect(controlScore(weaker, "gamma")).toBeLessThan(controlScore(stronger, "gamma"));
    expect(controlScore(weaker, "beta")).toBe(controlScore(stronger, "beta"));
    expect(controlScore(weaker, "alpha")).toBe(controlScore(stronger, "alpha"));
    const strongerRole = stronger.assets.find((asset) => asset.assetId === "beta")!.dependencyInputs.roleInputs![0]!;
    const weakerRole = weaker.assets.find((asset) => asset.assetId === "beta")!.dependencyInputs.roleInputs![0]!;
    expect(weakerRole).toMatchObject({ role: "oracle-nav", upstreamAssetId: "gamma", inheritedDimensions: ["oracle-nav"] });
    expect(weakerRole.score!).toBeLessThan(strongerRole.score!);
  });

  it("keeps an exit/control SCC diagnostic without a serial-cycle NR reason", () => {
    const fixed = exactThreeAssetFixedInput();
    const profiled = roleExtension(fixed, {
      alpha: [extensionRoleEdge("beta", "exit-dependency", 0.01)],
      beta: [extensionRoleEdge("alpha", "control-operator", 0.01)],
    });
    // Keep the local route fully bounded so only the intended role SCC is unknown.
    for (const asset of profiled.assets) {
      for (const review of asset.routeReviews) review.settlementSlaSec = 300;
    }
    const evaluated = evaluateV9FactSet(
      compileSafetyScoreV9FactSetFromFixedInput(fixed, profiled),
      V9_CANDIDATE_POLICY_V1,
    );
    expect(evaluated.dependencyPlan.cyclicComponents).toContainEqual(["alpha", "beta"]);
    expect(evaluated.dependencyPlan.serialCycleAssetIds).toEqual([]);
    for (const assetId of ["alpha", "beta"]) {
      const asset = evaluated.assets.find((candidate) => candidate.assetId === assetId)!;
      expect(
        asset.trace.finalGrade,
        JSON.stringify({
          nrReasons: asset.trace.nrReasons,
          dependencyReasons: asset.scoreInput.dependencyReasons,
          pillars: asset.scoreInput.pillars,
        }),
      ).not.toBe("NR");
      expect(asset.scoreInput.dependencyReasons.map((reason) => reason.code)).not.toContain(
        "implementation-parent-cycle",
      );
      expect(asset.scoreInput.dependencyReasons.map((reason) => reason.code)).not.toContain("parent-cycle");
      expect(asset.dependencyInputs.roleInputs).toEqual([
        expect.objectContaining({ cycleBlocked: true, boundedUnknown: true, score: null }),
      ]);
    }
  });

  it("rejects wrapper relationships that use a non-serial economic role", () => {
    const fixed = exactTwoAssetFixedInput({ omitAlphaReserve: true });
    const metaById = new Map<string, V9ExtensionRegistryMeta>([
      [
        "alpha",
        {
          id: "alpha",
          mechanismArchetype: "fiat-cash",
          launchDate: "1970-01-01",
          dependencies: [{ id: "beta", weight: 1, type: "wrapper" }],
          dependencyReview: {
            reviewedAt: "1970-01-01",
            reviewer: "Fixture reviewer",
            confidence: "verified",
            sources: [{ label: "Role review", url: "https://example.com/dependencies/alpha" }],
            rationale: "The wrapper relationship is deliberately assigned an incompatible role.",
            relationships: [
              {
                id: "beta",
                weight: 1,
                type: "wrapper",
                economicRole: "control-operator",
                reason: "Invalid wrapper role for this fixture.",
              },
            ],
          },
        },
      ],
      ["beta", { id: "beta", mechanismArchetype: "fiat-cash", launchDate: "1970-01-01" }],
    ]);

    const alpha = buildSafetyScoreV9BaselineExtension(fixed, { metaById }).assets.find(
      (asset) => asset.assetId === "alpha",
    )!;

    expect(alpha.dependencies).toMatchObject({
      diagnostics: { graphState: "invalid", issueCodes: ["invalid-role-type:beta"] },
      edges: [],
    });
  });

  it("marks mutual serial claims as a dependency cycle", () => {
    const {
      schemaVersion: _schemaVersion,
      dexPayloadFingerprint: _dexPayloadFingerprint,
      redemptionPayloadFingerprint: _redemptionPayloadFingerprint,
      registryFingerprint: _registryFingerprint,
      inputMethodologyVersions: _inputMethodologyVersions,
      baseInputGenerationId: _baseInputGenerationId,
      ...draft
    } = exactTwoAssetFixedInput({ omitAlphaReserve: true });
    // Both manual serial claims require absent, not explicitly unmapped, live composition.
    const fixed = createReportCardsFixedInput({ ...draft, liveReserveMap: {} });
    const dependencyReview = (upstreamAssetId: string) => ({
      reviewedAt: "1970-01-01",
      reviewer: "Fixture reviewer",
      confidence: "verified" as const,
      sources: [{ label: "Cycle review", url: "https://example.com/dependencies/cycle" }],
      rationale: "The fixture deliberately creates a mutual serial claim.",
      relationships: [
        {
          id: upstreamAssetId,
          weight: 1,
          type: "wrapper" as const,
          economicRole: "serial-claim" as const,
          reason: "Mutual serial claim for cycle handling.",
        },
      ],
    });
    const metaById = new Map<string, V9ExtensionRegistryMeta>([
      [
        "alpha",
        {
          id: "alpha",
          mechanismArchetype: "fiat-cash",
          launchDate: "1970-01-01",
          dependencies: [{ id: "beta", weight: 1, type: "wrapper" }],
          dependencyReview: dependencyReview("beta"),
        },
      ],
      [
        "beta",
        {
          id: "beta",
          mechanismArchetype: "fiat-cash",
          launchDate: "1970-01-01",
          dependencies: [{ id: "alpha", weight: 1, type: "wrapper" }],
          dependencyReview: dependencyReview("alpha"),
        },
      ],
    ]);

    const baseline = buildSafetyScoreV9BaselineExtension(fixed, { metaById });

    expect(baseline.assets.find((asset) => asset.assetId === "alpha")!.dependencies).toMatchObject({
      diagnostics: { graphState: "cycle", issueCodes: ["dependency-cycle"], sccMemberAssetIds: ["alpha", "beta"] },
      edges: [expect.objectContaining({ economicRole: "serial-claim", upstreamAssetId: "beta" })],
    });
    expect(baseline.assets.find((asset) => asset.assetId === "beta")!.dependencies).toMatchObject({
      diagnostics: { graphState: "cycle", issueCodes: ["dependency-cycle"], sccMemberAssetIds: ["alpha", "beta"] },
      edges: [expect.objectContaining({ economicRole: "serial-claim", upstreamAssetId: "alpha" })],
    });
  });

  it.each([
    ["serial-claim", "wrapper", "serial-dependency"],
    ["basket-exposure", "collateral", "collateral-exposure"],
    ["exit-dependency", "mechanism", "local-component"],
    ["control-operator", "mechanism", "local-component"],
    ["oracle-nav", "mechanism", "local-component"],
  ] as const)("compiles a reviewed %s relationship from metadata", (economicRole, type, pathKind) => {
    const fixed = exactTwoAssetFixedInput({ mapAlphaCollateral: type === "collateral", omitAlphaReserve: type !== "collateral" });
    const weight = type === "collateral" ? 0.5 : 1;
    const metaById = new Map<string, V9ExtensionRegistryMeta>([
      ["alpha", {
        id: "alpha", mechanismArchetype: "fiat-cash", launchDate: "1970-01-01",
        dependencies: [{ id: "beta", type, weight }],
        dependencyReview: {
          reviewedAt: "1970-01-01", reviewer: "Fixture reviewer", confidence: "verified",
          sources: [{ label: "Role review", url: "https://example.com/roles" }],
          rationale: "The upstream supplies the explicitly reviewed economic relationship.",
          relationships: [{ id: "beta", type, weight, economicRole, reason: "Reviewed upstream relationship." }],
        },
      }],
      ["beta", { id: "beta", mechanismArchetype: "fiat-cash", launchDate: "1970-01-01" }],
    ]);
    const baseline = buildSafetyScoreV9BaselineExtension(fixed, { metaById });
    const compiled = compileSafetyScoreV9FactSetFromFixedInput(fixed, baseline).assets[0]!;
    expect(compiled.dependencies.edges).toMatchObject([{
      upstreamAssetId: "beta", economicRole, dependencyType: type, weight, pathKind,
      edgeKey: `${economicRole}:${type}:beta`,
    }]);
    expect(compiled.dependencies.status.observationState).toBe("known");
  });

  it("preserves the reviewed Frax USDB non-link", () => {
    const frax = {
      ...fraxMetaSource, reserves: fraxReserveSource.reserves, reserveReview: fraxReserveSource.reserveReview,
    } as unknown as V9ExtensionRegistryMeta;
    const usdb = frax.reserves!.find((reserve) => reserve.name.startsWith("USDB"))!;
    expect(frax.reserveReview?.nonLinkDispositions).toContainEqual(
      expect.objectContaining({
        reserveIndex: frax.reserves!.indexOf(usdb),
        disposition: "untracked-exogenous-asset",
        candidateCoinIds: ["usdb-bridge"],
      }),
    );
    const classifications = buildReviewedReserveClassifications(
      [{ ...usdb, coinId: "usdb-bridge", depType: "collateral" }],
      frax,
      Date.parse(`${frax.reserveReview!.reviewedAt}T00:00:00.000Z`) / 1_000,
    );
    expect(classifications).toEqual([
      expect.objectContaining({
        trackedAssetDisposition: "reviewed-non-link",
        trackedAssetId: null,
      }),
    ]);
  });

  it("builds a conservative baseline overlay without inventing missing reviews", () => {
    const fixed = exactFixedInput();
    const baseline = buildSafetyScoreV9BaselineExtension(fixed, {
      metaById: new Map([
        [
          "alpha",
          {
            id: "alpha",
            mechanismArchetype: "fiat-cash",
            launchDate: "2020-01-01",
          },
        ],
      ]),
    });
    expect(baseline.assets[0]).toMatchObject({
      assetId: "alpha",
      archetype: "fiat-cash",
      // The reviewed cash reserve backs the claim/custody components at the
      // bounded quality; assurance stays missing without a proof-of-reserves
      // report, and the captured DEX observation yields a derived exit route.
      mechanismRiskReview: {
        archetype: "fiat-cash",
        claimAndSegregation: { status: { observationState: "bounded-unknown" } },
        custodyContinuity: { status: { observationState: "bounded-unknown" } },
        assuranceAndReconciliation: { status: { observationState: "missing" } },
      },
      controlReview: null,
      economicControlReview: null,
      accessReview: null,
      routeReviews: [{ lane: "dex", routeId: "dex:primary", coverageClass: "exact-complete" }],
    });
    const compiled = compileSafetyScoreV9FactSetFromFixedInput(fixed, baseline);
    expect(compiled.assets[0]!.gaps.map((gap) => gap.reasonCode)).toEqual(
      expect.arrayContaining(["missing-access-review"]),
    );
    expect(evaluateV9FactSet(compiled, V9_CANDIDATE_POLICY_V1).assets[0]!.trace.finalGrade).not.toBe("NR");
  });

  describe("inherited freeze exposure named by a reserve slice", () => {
    // FreezeWatch resolves "inherited" from any positive freezable reserve
    // share with no parent required, so a reserve-side inherited verdict has
    // no `variantOf`/`mintAuthority.inheritedFrom` to name. Before this branch
    // accepted the reserve edge, those assets scored `missing-access-review`
    // ("we never looked") and curators were pushed to write
    // a direct false verdict instead — the wave-1 over-suppression of 29
    // honest verdicts, restored in `1134ab32f`.
    const inheritedReview = {
      reviewedStatus: "inherited" as const,
      evidence: "Reserve holds a directly freezable upstream stablecoin.",
      reviewer: "test",
      reviewedAt: "1970-01-01",
      sources: [{ label: "Issuer transparency page", url: "https://example.test/reserves" }],
    };
    const upstreamMeta = (id: string, freezeCapable: boolean) => ({
      id,
      mechanismArchetype: "fiat-cash" as const,
      launchDate: "2020-01-01",
      blacklistabilityReview: {
        reviewedStatus: freezeCapable,
        evidence: "Contract exposes an owner-only blacklist.",
        reviewer: "test",
        reviewedAt: "1970-01-01",
        sources: [{ label: "Contract", url: "https://example.test/contract" }],
      },
    });
    const holderMeta = (reserves: { name: string; pct: number; coinId?: string }[]) => ({
      id: "alpha",
      mechanismArchetype: "fiat-cash" as const,
      launchDate: "2020-01-01",
      blacklistabilityReview: inheritedReview,
      reserves: reserves.map((reserve) => ({ ...reserve, risk: "low" as const })),
    });
    // `upstreamAssetId` is validated against the compiled fact set's active
    // asset set, so every candidate upstream has to be a scored asset. The
    // three-asset harness supplies alpha + beta + gamma.
    const threeAssetInput = () => exactThreeAssetFixedInput();
    const buildExtension = (entries: [string, unknown][]) =>
      buildSafetyScoreV9BaselineExtension(threeAssetInput(), {
        metaById: new Map([
          ...entries,
          ...(["alpha", "beta", "gamma"] as const)
            .filter((id) => !entries.some(([entryId]) => entryId === id))
            .map((id) => [id, { id, mechanismArchetype: "fiat-cash", launchDate: "2020-01-01" }] as [string, unknown]),
        ]) as never,
      });
    const buildAccess = (entries: [string, unknown][]) => buildExtension(entries).assets[0]!.accessReview;

    it("names the largest directly freeze-capable reserve upstream and grants the disposition", () => {
      const entries: [string, unknown][] = [
        [
          "alpha",
          holderMeta([
            { name: "USDC", pct: 10, coinId: "beta" },
            { name: "USDT", pct: 40, coinId: "gamma" },
          ]),
        ],
        ["beta", upstreamMeta("beta", true)],
        ["gamma", upstreamMeta("gamma", true)],
      ];
      const access = buildAccess(entries);
      expect(access?.freeze.structuralDisposition).toBe("inherited-upstream");
      expect(access?.freeze.reviews).toHaveLength(1);
      expect(access?.freeze.reviews[0]).toMatchObject({
        source: "upstream",
        reach: "possible",
        upstreamAssetId: "gamma",
        // A reserve upstream freezes the holding, not the mint surface, so it
        // must not share a failure domain with a declared parent.
        failureDomains: [{ kind: "reserve-issuer", key: "asset:gamma" }],
      });
      // Scoring-visible state is unchanged: the disposition only reclassifies
      // the gap from missing data to a measured structural fact.
      expect(access?.freeze.status.observationState).toBe("bounded-unknown");

      const compiled = compileSafetyScoreV9FactSetFromFixedInput(threeAssetInput(), buildExtension(entries));
      const freezeGaps = compiled.assets
        .find((asset) => asset.assetId === "alpha")!
        .gaps.filter((gap) => gap.gapId.includes(":gap:access:freeze"));
      expect(freezeGaps).toContainEqual(expect.objectContaining({
        reasonCode: "inherited-access-exposure", responsibility: "measured-adverse",
        causeProof: expect.objectContaining({ cause: "D", adverseFactId: "alpha:access:freeze:inherited-upstream" }),
      }));
      expect(freezeGaps.every((gap) => gap.causeProof.cause === "D")).toBe(true);
    });

    it("ties break on the lexicographically first id so the fact set replays byte-for-byte", () => {
      const access = buildAccess([
        [
          "alpha",
          holderMeta([
            { name: "USDT", pct: 25, coinId: "gamma" },
            { name: "USDC", pct: 25, coinId: "beta" },
          ]),
        ],
        ["beta", upstreamMeta("beta", true)],
        ["gamma", upstreamMeta("gamma", true)],
      ]);
      expect(access?.freeze.reviews[0]).toMatchObject({ upstreamAssetId: "beta" });
    });

    it("a declared parent still wins over a reserve slice", () => {
      const access = buildAccess([
        ["alpha", { ...holderMeta([{ name: "USDT", pct: 90, coinId: "gamma" }]), variantOf: "beta" }],
        ["beta", upstreamMeta("beta", true)],
        ["gamma", upstreamMeta("gamma", true)],
      ]);
      expect(access?.freeze.reviews[0]).toMatchObject({
        upstreamAssetId: "beta",
        failureDomains: [{ kind: "mint-control", key: "asset:beta" }],
      });
    });

    it("refuses to name an unnamed, unscored, or not-directly-freezable upstream but still measures it", () => {
      const cases: [string, [string, unknown][]][] = [
        // No `coinId`: the slice names no asset, so there is nothing to attribute.
        ["unnamed", [["alpha", holderMeta([{ name: "USDC", pct: 90 }])]]],
        // `coinId` outside the active (scored) set — naming it would make the
        // whole fact set unparseable.
        ["unscored", [["alpha", holderMeta([{ name: "USDC", pct: 90, coinId: "delta" }])]]],
        // Upstream that cannot itself freeze holder balances directly: naming it
        // would assert a chain this branch does not verify.
        [
          "not-freeze-capable",
          [
            ["alpha", holderMeta([{ name: "USDC", pct: 90, coinId: "beta" }])],
            ["beta", upstreamMeta("beta", false)],
          ],
        ],
      ];
      for (const [label, entries] of cases) {
        const access = buildAccess(entries);
        // Owner ruling 2026-08-10: no upstream identity may be asserted, but
        // the evidenced inherited verdict is a measured structural fact rather
        // than missing data, so the review is retained instead of dropped —
        // dropping it published these assets as never reviewed.
        expect(access?.freeze.structuralDisposition, label).toBe("inherited-untracked-upstream");
        expect(access?.freeze.reviews, label).toMatchObject([
          {
            source: "blacklist",
            reach: "possible",
            upstreamAssetId: null,
            failureDomains: [],
          },
        ]);
        expect(access?.freeze.status.observationState, label).toBe("bounded-unknown");
      }
    });

    it("classifies the untracked-upstream gap as measured exposure, not a missing review", () => {
      const entries: [string, unknown][] = [["alpha", holderMeta([{ name: "USDC", pct: 90 }])]];
      const compiled = compileSafetyScoreV9FactSetFromFixedInput(threeAssetInput(), buildExtension(entries));
      const freezeGaps = compiled.assets
        .find((asset) => asset.assetId === "alpha")!
        .gaps.filter((gap) => gap.gapId.includes(":gap:access:freeze"));
      expect(freezeGaps).toContainEqual(expect.objectContaining({
        reasonCode: "inherited-access-exposure", responsibility: "measured-adverse",
        causeProof: expect.objectContaining({ cause: "D", adverseFactId: "alpha:access:freeze:inherited-untracked-upstream" }),
      }));
      expect(freezeGaps.every((gap) => gap.causeProof.cause === "D")).toBe(true);
      expect(compiled.assets.find((asset) => asset.assetId === "alpha")!.accessReview.freeze.structuralDisposition).toBe("inherited-untracked-upstream");
    });
  });

  it("does not let a legacy liquidity summary override admitted same-notional exit facts", () => {
    const evaluate = (liquidityScore: number) => evaluateV9FactSet(
      compileSafetyScoreV9FactSetFromFixedInput(exactFixedInput({ liquidityScore }), extension()),
      V9_CANDIDATE_POLICY_V1,
    ).assets[0]!;
    const low = evaluate(1);
    const high = evaluate(99);
    expect(low.trace.ratingStatus).toBe("rated");
    expect(low.scoreInput.pillars.exit.score).toBe(high.scoreInput.pillars.exit.score);
    expect(low.trace.finalScore).toBe(high.trace.finalScore);
    expect(low.trace.finalGrade).toBe(high.trace.finalGrade);
  });

  it("quarantines one asset-local fact build failure as a pipeline gap, not issuer NR", () => {
    const fixed = exactFixedInput();
    const reviewed = extension();
    const reserve = fixed.liveReserveMap.alpha![0]!;
    reviewed.assets[0]!.reserveClassifications = [
      {
        exposureKey: computeSafetyScoreV9ReserveExposureKey(reserve),
        classificationKey: "fixture:conflicting-reserve",
        assetClass: "cryptoasset",
        issuerOrObligorKey: "issuer:alpha",
        riskFactors: ["counterparty"],
        liquidityHorizon: "immediate",
        maturityDaysMax: 0,
        failureDomains: [
          { kind: "reserve-issuer", key: "issuer:alpha" },
        ],
      },
    ];
    const materialized = materializeSafetyScoreV9FactSetExtension(
      fixed,
      reviewed,
    );

    const result =
      compileSafetyScoreV9FactSetWithIsolationFromValidatedExtension(
        fixed,
        materialized,
      );
    const asset = result.factSet.assets[0]!;
    const evaluated = evaluateV9FactSet(
      result.factSet,
      V9_CANDIDATE_POLICY_V1,
    );

    expect(result.quarantines).toEqual([
      {
        assetId: "alpha",
        code: "fact-build-failed",
        message: expect.any(String),
      },
    ]);
    expect(asset.gaps).toContainEqual(
      expect.objectContaining({
        gapId: "alpha:gap:asset-compilation",
        responsibility: "producer-failed",
      }),
    );
    expect(evaluated.assets[0]!.trace).toMatchObject({
      ratingStatus: "pipeline-gap",
      finalGrade: null,
      finalScore: null,
    });
  });

  it("keeps unaffected assets unchanged when one asset is quarantined", () => {
    const fixed = exactTwoAssetFixedInput();
    const metaById = new Map<string, V9ExtensionRegistryMeta>([
      [
        "alpha",
        {
          id: "alpha",
          mechanismArchetype: "fiat-cash",
          launchDate: "1970-01-01",
        },
      ],
      [
        "beta",
        {
          id: "beta",
          mechanismArchetype: "fiat-cash",
          launchDate: "1970-01-01",
        },
      ],
    ]);
    const baseline = buildSafetyScoreV9BaselineExtension(fixed, {
      metaById,
    });
    const clean = compileSafetyScoreV9FactSetFromFixedInput(
      fixed,
      baseline,
    );
    const isolated = structuredClone(baseline);
    const alpha = isolated.assets.find(
      (asset) => asset.assetId === "alpha",
    )!;
    expect(alpha.reserveClassifications[0]).toBeDefined();
    alpha.reserveClassifications[0]!.assetClass = "cryptoasset";
    const materialized = materializeSafetyScoreV9FactSetExtension(
      fixed,
      isolated,
    );

    const result =
      compileSafetyScoreV9FactSetWithIsolationFromValidatedExtension(
        fixed,
        materialized,
      );
    const evaluated = evaluateV9FactSet(
      result.factSet,
      V9_CANDIDATE_POLICY_V1,
    );

    expect(result.factSet.activeAssetIds).toEqual([
      "alpha",
      "beta",
    ]);
    expect(result.quarantines).toEqual([
      {
        assetId: "alpha",
        code: "fact-build-failed",
        message: expect.any(String),
      },
    ]);
    const isolatedBeta = result.factSet.assets.find(
      (asset) => asset.assetId === "beta",
    )!;
    const cleanBeta = clean.assets.find(
      (asset) => asset.assetId === "beta",
    )!;
    expect({ ...isolatedBeta, evidence: [] }).toEqual({
      ...cleanBeta,
      evidence: [],
    });
    expect(
      evaluated.assets.find((asset) => asset.assetId === "alpha")
        ?.trace,
    ).toMatchObject({ ratingStatus: "pipeline-gap", finalGrade: null, finalScore: null });
  });

  it("preserves parent dependencies when an upstream asset is quarantined", () => {
    const fixed = exactThreeAssetFixedInput();
    const reviewed = roleExtension(fixed, {
      beta: [
        {
          upstreamAssetId: "alpha",
          dependencyType: "mechanism",
          weight: 1,
          failureDomains: [],
        },
      ],
    });
    const alpha = reviewed.assets.find(
      (asset) => asset.assetId === "alpha",
    )!;
    alpha.reserveClassifications = [
      {
        exposureKey: computeSafetyScoreV9ReserveExposureKey(
          fixed.liveReserveMap.alpha![0]!,
        ),
        classificationKey: "fixture:conflicting-parent-reserve",
        assetClass: "cryptoasset",
        issuerOrObligorKey: "issuer:alpha",
        riskFactors: ["counterparty"],
        liquidityHorizon: "immediate",
        maturityDaysMax: 0,
        failureDomains: [
          { kind: "reserve-issuer", key: "issuer:alpha" },
        ],
      },
    ];
    const materialized = materializeSafetyScoreV9FactSetExtension(
      fixed,
      reviewed,
    );

    const result =
      compileSafetyScoreV9FactSetWithIsolationFromValidatedExtension(
        fixed,
        materialized,
      );
    const evaluated = evaluateV9FactSet(
      result.factSet,
      V9_CANDIDATE_POLICY_V1,
    );
    const beta = evaluated.assets.find(
      (asset) => asset.assetId === "beta",
    )!;

    expect(beta.trace).toMatchObject({
      ratingStatus: "pipeline-gap",
      finalGrade: null,
      finalScore: null,
    });
    expect(beta.scoreInput.parent).toMatchObject({
      required: true,
      score: null,
    });
    expect(
      result.factSet.assets
        .find((asset) => asset.assetId === "beta")!
        .dependencies.edges,
    ).toContainEqual(
      expect.objectContaining({
        upstreamAssetId: "alpha",
      }),
    );
    const candidate = buildSafetyScoreV9Candidate({
      fixedInput: fixed,
      extension: reviewed,
      publishedAtSec: fixed.clockSec,
    });
    expect(candidate.quarantineAffectedAssetIds).toEqual([
      "alpha",
      "beta",
    ]);
    expect(candidate.candidate.cards).toHaveLength(
      fixed.activeAssetIds.length,
    );
    expect(
      candidate.candidate.cards.find((card) => card.id === "alpha"),
    ).toMatchObject({ ratingStatus: "pipeline-gap", grade: null, score: null });
  });

});

interface WrapperFixture {
  fixed: FixedInput;
  extension: SafetyScoreV9FactSetExtensionV2;
  wrapper: AssetExtension;
}

function wrapperFixture(variantKind: "strategy-vault" | "risk-absorption" | "savings-passthrough"): WrapperFixture {
  const draft = makeV9TwoAssetFixedInput({ clockSec: Date.parse("2026-10-02T00:00:00Z") / 1_000 });
  draft.aggregateCirculatingById.beta = structuredClone(draft.aggregateCirculatingById.alpha!);
  draft.liveReserveMap.alpha = [{
    name: "Direct parent receipt",
    pct: 100,
    risk: "low",
    coinId: "beta",
    depType: "wrapper",
    assetClass: "protocol-position",
    issuerOrObligor: "asset:beta",
    riskFactors: ["smart-contract"],
    liquidityHorizon: "immediate",
  }];
  const fixed = rebuildFixed(draft);
  const extension = makeV9RoleExtension(fixed, {
    alpha: [{ upstreamAssetId: "beta", dependencyType: "wrapper", economicRole: "serial-claim", weight: 1, failureDomains: [] }],
  });
  const wrapper = extension.assets.find((asset) => asset.assetId === "alpha")!;
  wrapper.variantKind = variantKind;
  wrapper.dependencies!.source = "variant";
  return { fixed, extension, wrapper };
}



function immutableRootFixture() {
  const fixture = wrapperFixture("strategy-vault");
  const asset = structuredClone(compileSafetyScoreV9FactSetFromFixedInput(fixture.fixed, fixture.extension).assets
    .find((candidate) => candidate.assetId === "alpha")!);
  const address = "0x1111111111111111111111111111111111111111";
  fixture.wrapper.allocationScopeIdentityReview = {
    assetId: "alpha",
    registeredDeploymentKeys: [`ethereum:${address}`],
    deployments: [{
      chain: "ethereum", address, codeKind: "immutable", block: 123,
      observedAtSec: fixture.fixed.clockSec - 100,
      sourceUrl: "https://example.com/exact-immutable-root",
    }],
  };
  asset.economicControlReview.mint.status = v9Status("missing", "v9.control.mint-review");
  asset.economicControlReview.mint.upgrade = { state: "immutable", controlKey: null };
  const build = () => {
    const context = createAssetBuildContext(
      normalizeSafetyScoreV9CompilerInput(fixture.fixed), fixture.extension, fixture.wrapper, "a".repeat(64),
    );
    const facts = buildWrapperLocalFacts(context, asset);
    if (facts.applicability !== "wrapper") throw new Error("Expected wrapper facts");
    return { context, facts };
  };
  return { ...fixture, asset, build };
}


function independentLocalFixture(kind: "accounting" | "holder-entitlement") {
  const fixture = immutableRootFixture();
  const identity = structuredClone(fixture.wrapper.allocationScopeIdentityReview!);
  const sourceUrl = identity.deployments[0]!.sourceUrl;
  const fields = {
    assetId: "alpha", reviewer: "Exact local fixture", identity,
    reviewedAt: new Date((fixture.fixed.clockSec - 50) * 1_000).toISOString(),
    observedAtSec: fixture.fixed.clockSec - 100, expiresAtSec: fixture.fixed.clockSec + 100,
    rationale: "Exact independently reviewed local fact, not an aggregate review.",
    sources: [{ label: "Exact contract", url: sourceUrl }],
    observations: [{ sourceUrl, description: "Exact code and holder instrument at the reviewed pin." }],
  };
  fixture.wrapper.wrapperLocalReviews = [kind === "accounting"
    ? { ...fields, kind, mechanism: "vault-v2-share-accounting" }
    : { ...fields, kind, entitlement: "no-public-holder-withdrawal-or-unwrap" }];
  fixture.asset.economicControlReview.oracle.status = v9Status("missing", "v9.control.oracle-review");
  fixture.asset.economicControlReview.oracle.tier = null;
  fixture.asset.peg.status = v9Status("missing", "v9.peg.review");
  fixture.asset.exitRoutes = [];
  fixture.asset.exitStatus = v9Status("missing", "v9.exit.routes");
  return fixture;
}


function publishedLocalFixture(kind: "published-accounting" | "published-emergency-controls" | "published-withdrawal-terms") {
  const fixture = independentLocalFixture("accounting");
  const source = fixture.wrapper.wrapperLocalReviews![0]!;
  if (source.kind !== "accounting") throw new Error("Expected accounting fixture");
  const deployment = source.identity.deployments[0]!;
  const identity = { assetId: "alpha", deployments: [{
    chain: deployment.chain, address: deployment.address, sourceUrl: deployment.sourceUrl,
  }] };
  const { mechanism: _mechanism, ...common } = { ...source, identity };
  const review = kind === "published-accounting"
    ? { ...common, kind, mechanism: "fixed-face-accounting" }
    : kind === "published-emergency-controls"
      ? { ...common, kind, capabilities: ["pause", "attester-change"] }
      : { ...common, kind, terms: [{
        routeKey: "alpha:documented-withdrawal", deploymentKey: `${deployment.chain}:${deployment.address}`,
        sourceUrl: deployment.sourceUrl, outputAssetIds: ["beta"], holderAccess: "allowlisted",
        executionModel: "queued", cooldownSec: 604_800, settlementBoundSec: null,
        fee: { kind: "fixed-bps", bps: 10 }, prerequisites: ["manual-claim"],
      }] };
  fixture.wrapper.wrapperLocalReviews = [SafetyScoreV9WrapperLocalReviewSchema.parse(review)];
  // Published terms do not require an execution/runtime implementation pin.
  fixture.wrapper.allocationScopeIdentityReview!.deployments = [];
  return fixture;
}



describe("non-pure source-bound wrapper local facts", () => {




  it("rejects unsourced terms, impossible bounds, and unpinned mutable-root claims", () => {
    const fixture = publishedLocalFixture("published-withdrawal-terms");
    const review = fixture.wrapper.wrapperLocalReviews![0]!;
    if (review.kind !== "published-withdrawal-terms") throw new Error("Expected terms");
    expect(SafetyScoreV9WrapperLocalReviewSchema.safeParse({
      ...review, terms: [{ ...review.terms[0], sourceUrl: "https://example.com/unreviewed" }],
    }).success).toBe(false);
    expect(SafetyScoreV9WrapperLocalReviewSchema.safeParse({
      ...review, terms: [{ ...review.terms[0], settlementBoundSec: 1 }],
    }).success).toBe(false);
    const pinned = independentLocalFixture("accounting").wrapper.wrapperLocalReviews![0]!;
    if (pinned.kind !== "accounting") throw new Error("Expected accounting fixture");
    const { kind: _kind, mechanism: _mechanism, ...fields } = pinned;
    expect(SafetyScoreV9WrapperLocalReviewSchema.safeParse({
      ...fields, kind: "contract-mutability", mutability: "upgradeable-root", minimumPublicDelaySec: null,
    }).success).toBe(false);
  });

});



describe("wrapper-local loss absorption and custody scope", () => {















  it("carries the reviewed catalog inheritance boundary and its source evidence into published wrapper facts", () => {
    const fixture = wrapperFixture("strategy-vault");
    const review = ParentBackingInheritanceSchema.parse(lorenzoMeta.parentBackingInheritance);
    const baseline = buildSafetyScoreV9BaselineExtension(fixture.fixed, {
      metaById: metaMap(
        alphaMeta({ variantKind: "strategy-vault", variantOf: "beta", parentBackingInheritance: review }),
        alphaMeta({ id: "beta" }),
      ),
    });
    const projected = baseline.assets.find((asset) => asset.assetId === "alpha")!;
    fixture.wrapper.parentBackingInheritance = projected.parentBackingInheritance;
    fixture.wrapper.researchEvidence = projected.researchEvidence;
    fixture.wrapper.componentEvidence = projected.componentEvidence;
    const factSet = compileSafetyScoreV9FactSetFromFixedInput(fixture.fixed, fixture.extension);
    const asset = factSet.assets.find((asset) => asset.assetId === "alpha")!;
    if (asset.wrapperLocalFacts.applicability !== "wrapper") throw new Error("Expected wrapper facts");
    const withholding = asset.wrapperLocalFacts.parentBackingInheritance!;
    expect(withholding).toMatchObject({ state: "withheld", reason: review.reason });
    expect(withholding.evidenceRefIds.map((id) => asset.evidence.find((evidence) => evidence.evidenceId === id)?.url).sort())
      .toEqual(review.sources.map((source) => source.url).sort());
    const evaluated = evaluateV9FactSet(factSet, V9_CANDIDATE_POLICY_V1).assets.find((asset) => asset.assetId === "alpha")!;
    expect(evaluated.backing.contributions.some((entry) => entry.componentKey.startsWith("reserve:inherited-backing:")))
      .toBe(false);
  });



});

describe("Safety Score V9 wrapper fact dispositions", () => {

  it.each(["accounting", "holder-entitlement"] as const)("rejects a %s review whose identity names a different holder instrument", (kind) => {
    const source = wrapperLocalReviews.localReviews.find((review) => review.kind === kind)!;
    expect(SafetyScoreV9WrapperLocalReviewSchema.safeParse({
      ...source, identity: { ...source.identity, assetId: "different-instrument" },
    }).success).toBe(false);
  });


  it("withholds reviewed mixed-book backing for any asset ID while preserving other wrappers' inheritance, caps, peg and supply", () => {
    const original = makeV9CohortFixedInput(["susd1plus-lorenzo"]);
    const parentHolding = {
      name: "Admitted parent token claim", pct: 100, risk: "low" as const,
      coinId: "alpha", depType: "wrapper" as const, assetClass: "stablecoin" as const,
      issuerOrObligor: "asset:alpha", liquidityHorizon: "immediate" as const,
    };
    const fixed = normalizeFixedInput({
      ...original, baseInputGenerationId: undefined,
      liveReserveMap: {
        ...original.liveReserveMap, beta: [parentHolding], "susd1plus-lorenzo": [parentHolding],
      },
    });
    const edge: V9ExtensionDependencyEdge = {
      upstreamAssetId: "alpha",
      dependencyType: "wrapper",
      weight: 1,
      economicRole: "serial-claim",
      failureDomains: [],
    };
    const extension = makeV9RoleExtension(fixed, {
      beta: [edge],
      "susd1plus-lorenzo": [edge],
    });
    for (const asset of extension.assets.filter((asset) => asset.assetId !== "alpha")) {
      asset.variantKind = "strategy-vault";
      asset.dependencies!.source = "variant";
      const review = asset.mechanismRiskReview;
      if (review?.archetype !== "fiat-cash") throw new Error("Expected fiat review fixture");
      review.claimAndSegregation.quality = "weak";
      review.custodyContinuity.quality = "weak";
      review.assuranceAndReconciliation.quality = "weak";
    }
    // Deliberately attach the review to a different ID: the former exception
    // asset inherits normally when no withholding review is authored.
    extension.assets.find((asset) => asset.assetId === "beta")!.parentBackingInheritance =
      ParentBackingInheritanceSchema.parse(lorenzoMeta.parentBackingInheritance);
    const compiled = compileSafetyScoreV9FactSetFromFixedInput(fixed, extension);
    const evaluated = evaluateV9FactSet(compiled, V9_CANDIDATE_POLICY_V1);
    const strategy = evaluated.assets.find((asset) => asset.assetId === "beta")!;
    const wrapper = evaluated.assets.find((asset) => asset.assetId === "susd1plus-lorenzo")!;
    const parent = evaluated.assets.find((asset) => asset.assetId === "alpha")!;
    expect(wrapper.backing.contributions).toContainEqual(expect.objectContaining({
      componentKey: "reserve:inherited-backing:alpha",
    }));
    expect(strategy.backing.contributions.some((entry) => entry.componentKey.startsWith("reserve:inherited-backing:")))
      .toBe(false);
    expect(strategy.backing.score!).toBeLessThan(wrapper.backing.score!);
    expect(strategy.trace.wrapperParentLimit?.parentScore).toBe(parent.trace.inheritableScore);
    const strategyFacts = compiled.assets.find((asset) => asset.assetId === strategy.assetId)!;
    const wrapperFacts = compiled.assets.find((asset) => asset.assetId === wrapper.assetId)!;
    expect(strategyFacts.dependencies.edges[0]).toMatchObject({
      upstreamAssetId: "alpha", economicRole: "serial-claim", weight: 1,
    });
    expect(strategyFacts.peg.pegScore).toBe(wrapperFacts.peg.pegScore);
    expect(strategyFacts.peg.activeDepegBps).toBe(wrapperFacts.peg.activeDepegBps);
    expect(strategyFacts.supply?.circulatingUsd).toBe(wrapperFacts.supply?.circulatingUsd);
    expect(strategyFacts.variantKind).toBe("strategy-vault");
  });

  it.each(["serial-claim", "basket-exposure"] as const)(
    "inherits %s Backing without fabricating wrapper applicability", (economicRole) => {
      const original = makeV9TwoAssetFixedInput({ omitAlphaReserve: true });
      const fixed = economicRole === "serial-claim" ? original : normalizeFixedInput({
        ...original, baseInputGenerationId: undefined,
        liveReserveMap: { ...original.liveReserveMap, alpha: [{
          name: "Admitted basket parent holding", pct: 100, risk: "low", coinId: "beta",
          depType: "collateral", assetClass: "stablecoin", issuerOrObligor: "asset:beta",
          liquidityHorizon: "immediate",
        }] },
      });
      const extension = makeV9RoleExtension(fixed, {
        alpha: [{
          upstreamAssetId: "beta", dependencyType: economicRole === "serial-claim" ? "mechanism" : "collateral",
          economicRole, weight: 1, failureDomains: [],
        }],
      });
      const alpha = extension.assets.find((asset) => asset.assetId === "alpha")!;
      alpha.variantKind = null;
      alpha.dependencies!.source = "curated-reserve";
      alpha.dependencies!.baseSource = "curated-reserve";
      const compiled = compileSafetyScoreV9FactSetFromFixedInput(fixed, extension);
      const facts = compiled.assets.find((asset) => asset.assetId === "alpha")!;
      expect(facts.wrapperLocalFacts.applicability).not.toBe("wrapper");
      expect(facts.reserveExposures).toHaveLength(economicRole === "serial-claim" ? 0 : 1);
      const evaluated = evaluateV9FactSet(compiled, V9_CANDIDATE_POLICY_V1);
      const child = evaluated.assets.find((asset) => asset.assetId === "alpha")!;
      const parent = evaluated.assets.find((asset) => asset.assetId === "beta")!;
      if (economicRole === "serial-claim") expect(child.trace.wrapperParentLimit).toBeNull();
      else expect(child.trace.wrapperParentLimit).toMatchObject({ form: "pure", appliedDiscount: 3 });
      expect(child.backing.contributions).toContainEqual(expect.objectContaining({ upstreamAssetId: "beta" }));
      expect(child.backing.contributions.find(entry => entry.upstreamAssetId === "beta")!.evidenceRefIds)
        .toEqual(expect.arrayContaining(facts.dependencies.status.evidenceRefIds));
      expect(child.backing.contributions.some(entry => entry.source === "mechanism")).toBe(true);
      if (economicRole === "serial-claim") {
        expect(child.trace.finalScore!).toBeLessThanOrEqual(parent.trace.inheritableScore!);
        expect(child.dependencyInputs.serial).toContainEqual(expect.objectContaining({
          upstreamAssetId: "beta", score: parent.trace.inheritableScore,
        }));
      }
      // A variant label alone must not recreate this positive curated witness.
      alpha.dependencies!.source = "variant";
      const labelOnly = evaluateV9FactSet(
        compileSafetyScoreV9FactSetFromFixedInput(fixed, extension), V9_CANDIDATE_POLICY_V1,
      ).assets.find(asset => asset.assetId === "alpha")!;
      expect(labelOnly.backing.contributions.some(entry =>
        entry.componentKey.startsWith("reserve:inherited-backing:"))).toBe(false);
    },
  );











});

// Twenty assets: one quarantined asset plus its one dependent is exactly the 10%
// the unchanged 9/10 healthy-asset publication gate allows.
const EXTRA_ASSET_IDS = Array.from({ length: 18 }, (_, index) => `gamma-${String(index + 1).padStart(2, "0")}`);
const fixedInput = makeV9CohortFixedInput(EXTRA_ASSET_IDS);
const INPUT_HEALTH: V9PublicationInputHealth = {
  dex: { state: "current", generationId: fixedInput.dexGenerationId, updatedAtSec: fixedInput.clockSec },
  redemption: { state: "not-applicable", generationId: null, updatedAtSec: null },
  liveReserves: { state: "available", coverageRatio: 1 },
};
const FUTURE_BLACKLISTABILITY_REVIEW = {
  reviewedStatus: true,
  sourceFreeRationale: "Fixture-only review.",
  evidence: "Future review.",
  reviewer: "Fixture reviewer",
  reviewedAt: "2026-07-14",
};

/** Beta holds a serial claim on alpha, so alpha's quarantine must reach beta. */
function reviewedExtension(): SafetyScoreV9FactSetExtensionV2 {
  return makeV9RoleExtension(fixedInput, {
    beta: [{ upstreamAssetId: "alpha", dependencyType: "mechanism", weight: 1, failureDomains: [] }],
  });
}

function withMalformedArchetype(extension: SafetyScoreV9FactSetExtensionV2, assetId: string) {
  const asset = extension.assets.find((candidate) => candidate.assetId === assetId)!;
  Reflect.set(asset.mechanismRiskReview!, "archetype", "invalid-local-archetype");
  return extension;
}

function candidateFor(extension: unknown) {
  return buildSafetyScoreV9Candidate({ fixedInput, extension, publishedAtSec: fixedInput.clockSec });
}

function registryCandidate(alpha: V9ExtensionRegistryMeta, registryFingerprint = fixedInput.registryFingerprint) {
  return buildSafetyScoreV9Candidate({
    fixedInput,
    publishedAtSec: fixedInput.clockSec,
    registry: {
      registryFingerprint,
      metaById: new Map(
        [alpha, alphaMeta({ id: "beta" }), ...EXTRA_ASSET_IDS.map((id) => alphaMeta({ id }))].map((meta) => [
          meta.id,
          meta,
        ]),
      ),
    },
  });
}

function assess(result: Readonly<SafetyScoreV9CandidatePipelineResult>) {
  return assessV9Publication({
    inputHealth: INPUT_HEALTH,
    candidate: result.candidate,
    acceptedPublication: null,
    coverageFloors: [],
    quarantinedAssetIds: result.quarantines.map((quarantine) => quarantine.assetId),
    quarantineAffectedAssetIds: result.quarantineAffectedAssetIds,
  });
}

// Attribution copy counts cohort members; it is not asset-local financial state.
function cardFinancialState(card: SafetyScoreV9Card) {
  return {
    ...card,
    scoreTrace: {
      ...card.scoreTrace,
      adverseAttribution: {
        ...card.scoreTrace.adverseAttribution,
        items: card.scoreTrace.adverseAttribution.items.map(({ message: _message, ...item }) => item),
      },
    },
  };
}

function expectUnaffectedCardsIdentical(
  clean: Readonly<SafetyScoreV9CandidatePipelineResult>,
  isolated: Readonly<SafetyScoreV9CandidatePipelineResult>,
  affectedAssetIds: readonly string[],
) {
  const cleanById = new Map(clean.candidate.cards.map((card) => [card.id, stableJsonStringifyV1(cardFinancialState(card))]));
  expect(isolated.candidate.cards.map((card) => card.id)).toEqual(fixedInput.activeAssetIds);
  for (const card of isolated.candidate.cards) {
    if (affectedAssetIds.includes(card.id)) {
      expect(card).toMatchObject({ ratingStatus: "pipeline-gap", grade: null, score: null });
      continue;
    }
    expect(stableJsonStringifyV1(cardFinancialState(card))).toBe(cleanById.get(card.id));
  }
}

describe("Safety Score v9 extension admission quarantine", { timeout: V9_EVALUATION_TEST_TIMEOUT_MS }, () => {
  it("quarantines one malformed local archetype and publishes the rest through the unchanged gate", () => {
    const clean = candidateFor(reviewedExtension());
    expect(clean.quarantines).toEqual([]);
    expect(assess(clean)).toEqual({ decision: "publish", reasons: [], affectedAssetIds: [] });

    const isolated = candidateFor(withMalformedArchetype(reviewedExtension(), "alpha"));

    expect(isolated.quarantines).toEqual([
      {
        assetId: "alpha",
        code: "fact-validation-failed",
        message: expect.stringMatching(/^mechanismRiskReview\.archetype: /),
      },
    ]);
    expect(isolated.quarantineAffectedAssetIds).toEqual(["alpha", "beta"]);
    expectUnaffectedCardsIdentical(clean, isolated, ["alpha", "beta"]);
    expect(
      isolated.compiledFacts.assets.find((asset) => asset.assetId === "beta")!.dependencies.edges,
    ).toContainEqual(expect.objectContaining({ upstreamAssetId: "alpha" }));
    expect(assess(isolated)).toEqual({ decision: "publish", reasons: [], affectedAssetIds: ["alpha", "beta"] });

    // The admitted extension is a replay input: it carries the quarantine and
    // reproduces the same publication instead of silently rating alpha.
    expect(isolated.extension.assets.find((asset) => asset.assetId === "alpha")).toMatchObject({
      mechanismRiskReview: null,
      admissionQuarantine: { code: "fact-validation-failed", path: "mechanismRiskReview.archetype" },
    });
    const replayed = candidateFor(isolated.extension);
    expect(replayed.quarantines).toEqual(isolated.quarantines);
    expect(stableJsonStringifyV1(replayed.candidate.cards)).toBe(stableJsonStringifyV1(isolated.candidate.cards));
  });

  it("holds when a second quarantine pushes affected assets past the unchanged 10% allowance", () => {
    const isolated = candidateFor(withMalformedArchetype(withMalformedArchetype(reviewedExtension(), "alpha"), "gamma-01"));

    expect(isolated.quarantines.map((quarantine) => quarantine.assetId)).toEqual(["alpha", "gamma-01"]);
    expect(isolated.quarantineAffectedAssetIds).toEqual(["alpha", "beta", "gamma-01"]);
    const assessment = assess(isolated);
    expect(assessment.decision).toBe("hold");
    expect(assessment.affectedAssetIds).toEqual(["alpha", "beta", "gamma-01"]);
    expect(assessment.reasons).toEqual(
      expect.arrayContaining(
        ["alpha", "beta", "gamma-01"].map((assetId) =>
          expect.objectContaining({ code: "producer-failed-pipeline-gap", assetId, effect: "pipeline-gap" }),
        ),
      ),
    );
  });

  it("converts a future-dated registry review into one asset-local quarantine at extension build", () => {
    const clean = registryCandidate(alphaMeta());
    expect(clean.quarantines).toEqual([]);

    const isolated = registryCandidate(alphaMeta({ blacklistabilityReview: FUTURE_BLACKLISTABILITY_REVIEW }));

    expect(isolated.quarantines).toEqual([
      {
        assetId: "alpha",
        code: "fact-build-failed",
        message: expect.stringMatching(/^accessReview: .*later than the scoring clock/),
      },
    ]);
    expect(isolated.quarantineAffectedAssetIds).toEqual(["alpha"]);
    expectUnaffectedCardsIdentical(clean, isolated, ["alpha"]);
    expect(assess(isolated)).toEqual({ decision: "publish", reasons: [], affectedAssetIds: ["alpha"] });
  });

  it("quarantines reserve normalization failure in the dependency prepass while preserving a healthy peer", () => {
    const fixed = makeV9TwoAssetFixedInput({ omitAlphaReserve: true, clockSec: Date.parse("2026-10-09T12:00:00Z") / 1000 });
    const healthy = alphaMeta({
      id: "beta",
      reserves: [{
        name: "Custodied cash", pct: 100, risk: "very-low", assetClass: "cash",
        issuerOrObligor: "issuer:beta", riskFactors: ["custody", "counterparty"],
        liquidityHorizon: "immediate", maturityDaysMax: 0,
      }],
      reserveReview: {
        scope: "full-composition", confidence: "verified", reviewedAt: "2026-10-08",
        compositionAsOf: "2026-10-07", reviewer: "Fixture reviewer",
        rationale: "The fixture report enumerates the complete reserve book.",
        compositionBasis: "Fixture reserve report", knownUnknownExposure: "None",
        sources: [{ label: "Reserve report", url: "https://example.com/healthy-reserves" }], knownUnknownExposurePct: 0,
      },
    });
    const broken = alphaMeta({
      reserves: Array.from({ length: 335 }, (_, index) => ({
        name: `holding-${index}`, pct: 0.3, risk: "very-low", assetClass: "stablecoin",
        coinId: "beta", depType: "collateral", issuerOrObligor: "issuer:beta",
        riskFactors: ["counterparty"], liquidityHorizon: "immediate",
      })),
      reserveReview: {
        scope: "full-composition", confidence: "verified", reviewedAt: "2026-10-08",
        compositionAsOf: "2026-10-07", reviewer: "Fixture reviewer",
        rationale: "The signed report enumerates the complete reserve book.",
        compositionBasis: "Signed reserve report", knownUnknownExposure: "None",
        sources: [{ label: "Reserve report", url: "https://example.com/reserves" }], knownUnknownExposurePct: 0,
      },
    });
    const extension = buildSafetyScoreV9BaselineExtension(fixed, { metaById: new Map([["alpha", broken], ["beta", healthy]]) });
    expect(extension.assets[0]!.admissionQuarantine).toMatchObject({
      code: "fact-build-failed", path: "dependencies",
      message: "Reviewed reserve rounding has no nonnegative reconciliation row",
    });
    expect(extension.assets[1]!.admissionQuarantine).toBeUndefined();
    const isolated = buildSafetyScoreV9Candidate({ fixedInput: fixed, extension, publishedAtSec: fixed.clockSec });
    const clean = buildSafetyScoreV9Candidate({
      fixedInput: fixed, publishedAtSec: fixed.clockSec,
      registry: { registryFingerprint: fixed.registryFingerprint, metaById: new Map([["alpha", alphaMeta()], ["beta", healthy]]) },
    });
    expect(isolated.quarantines.map((entry) => entry.assetId)).toEqual(["alpha"]);
    expect(isolated.quarantineAffectedAssetIds).toEqual(["alpha"]);
    expect(isolated.candidate.cards.find((card) => card.id === "alpha")).toMatchObject({ ratingStatus: "pipeline-gap", score: null });
    const beta = isolated.candidate.cards.find((card) => card.id === "beta")!;
    expect(beta.ratingStatus).not.toBe("pipeline-gap");
    expect(cardFinancialState(beta)).toEqual(cardFinancialState(clean.candidate.cards.find((card) => card.id === "beta")!));
    expect(() => buildSafetyScoreV9BaselineExtension(fixed, { metaById: new Map([["alpha", broken]]) }))
      .toThrow(/no registry metadata for beta/);
  });
  it("still fails the whole cohort on global registry, envelope, or asset-identity invalidity", () => {
    expect(() => candidateFor({ ...reviewedExtension(), registryFingerprint: "f".repeat(64) })).toThrow(
      /registry fingerprint/,
    );
    expect(() => registryCandidate(alphaMeta(), "f".repeat(64))).toThrow(/registry fingerprint/);

    const missing = reviewedExtension();
    missing.assets = missing.assets.filter((asset) => asset.assetId !== "gamma-18");
    expect(() => candidateFor(missing)).toThrow(/active set mismatch/);

    const duplicated = reviewedExtension();
    duplicated.assets = [...duplicated.assets, structuredClone(duplicated.assets[0]!)];
    expect(() => candidateFor(duplicated)).toThrow(/Duplicate canonical key: alpha/);

    const anonymous = reviewedExtension();
    Reflect.set(anonymous.assets[0]!, "assetId", " alpha ");
    expect(() => candidateFor(anonymous)).toThrow(/no canonical assetId/);

    expect(() => candidateFor({ ...reviewedExtension(), routeFreshness: { dexMaxAgeSec: -1 } })).toThrow(/routeFreshness/);
  });
});
