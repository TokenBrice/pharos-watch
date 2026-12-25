import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { URL, fileURLToPath } from "node:url";
import type { OracleRiskProfile, OracleRiskBranch } from "@shared/types/stablecoin-meta-control-schemas";
import { evaluateV9FactSet } from "@shared/lib/safety-score-v9/evaluate-set";
import { unknownQuality, V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import type { V9EconomicControlResult } from "@shared/lib/safety-score-v9/control-primitives";
import { V9EconomicControlReviewV2Schema, type V9EconomicControlReviewV2 } from "@shared/types/safety-score-v9-facts";
import { OracleRiskProfileSchema } from "@shared/types/stablecoin-meta-control-schemas";
import { buildSafetyScoreV9BaselineExtension } from "../safety-score-v9/extension";
import { normalizeFixedInput } from "../report-cards-fixed-input";
import { makeV9FixedInput, V9_EVALUATION_TEST_TIMEOUT_MS } from "../../test-helpers/v9-fixed-input";
import { compileSafetyScoreV9FactSet, internalPriceMeta, metaMap, reviewedOracleMeta } from "./safety-score-v9-fact-set.test-support";
import { ReviewEvidenceBuilder } from "@shared/lib/safety-score-v9/review-evidence";
import {
  canonicalizeLenderBookObservation,
  deriveLenderBookObservationIdentity,
  lenderOracleBranchKey,
} from "@shared/lib/safety-score-v9/lender-book-registry";
import type { LenderBookObservation, LenderMarketObservation } from "@shared/types/safety-score-v9-lender-book";
import { adaptOracleReview, deriveMorphoOracleBranchMateriality, deriveOracleBranchMateriality } from "../safety-score-v9/extension-oracle";
import type { V9ExtensionRegistryMeta } from "../safety-score-v9/extension-shared";
import type { OracleRiskTier } from "@shared/types/oracle-risk";

const morphoCore = "0x1111111111111111111111111111111111111111";
const morphoOracle = "0x2222222222222222222222222222222222222222";
const morphoVault = "0x3333333333333333333333333333333333333333";
const marketWord = (digit: string) => `0x${digit.repeat(64)}`;

const directMinter = "0x4444444444444444444444444444444444444444";
type Path = NonNullable<OracleRiskProfile["paths"]>[number];
const sources = [{ label: "Verified deployed source", url: "https://example.com/deployed-source" }];

function path(id: string, disposition: "branches-required" | "top-level-only" | "not-applicable", address: string): Path {
  return {
    id,
    chain: "ethereum",
    address,
    pricingAuthority: disposition === "not-applicable" ? "none" : disposition === "top-level-only" ? "internal-price" : "external-price",
    ...(disposition === "branches-required" ? { branchId: "eth" } : {}),
    applicability: {
      disposition,
      reviewedAt: "1970-01-01",
      reviewer: "Fixture path reviewer",
      confidence: "verified",
      rationale: disposition === "not-applicable" ? "No pricing authority." : "Reviewed pricing authority.",
      sources,
    },
  };
}

const allocationPath = () => path("allocation", "not-applicable", morphoOracle);

function evaluate(profile: OracleRiskProfile, clockSec?: number, meta = reviewedOracleMeta()) {
  const fixed = makeV9FixedInput({ clockSec });
  meta.oracleRisk = OracleRiskProfileSchema.parse(profile);
  const extension = buildSafetyScoreV9BaselineExtension(fixed, { metaById: metaMap(meta) });
  const facts = compileSafetyScoreV9FactSet(fixed, extension);
  const evaluated = evaluateV9FactSet(facts, V9_CANDIDATE_POLICY_V1).assets[0]!;
  return { extension, facts, oracle: facts.assets[0]!.economicControlReview.oracle, control: evaluated.control, trace: evaluated.trace };
}

function lendingProfile(): OracleRiskProfile {
  const profile = reviewedOracleMeta().oracleRisk!;
  profile.tier = "standard-external";
  profile.branches![0]!.tier = "standard-external";
  profile.paths = [path("core", "branches-required", morphoCore), allocationPath()];
  return profile;
}

const policy = V9_CANDIDATE_POLICY_V1.policy.semantic;
const quality = (tier: OracleRiskTier) => tier === "opaque-or-unknown"
  ? unknownQuality("control", undefined) : policy.control.oracleTierQuality[tier];
const oracleComponent = (control: V9EconomicControlResult) => control.components.find((c) => c.componentKey === "oracle");
const oracleReasons = (control: V9EconomicControlResult) => control.reasons.filter((reason) => reason.path.includes("oracle"));

describe("lapsed oracle reviews", () => {
  const end = policy.evidence.evidenceExpiry.reviewedResearchMaxAgeSec; // Fixtures were reviewed at Unix epoch.
  const unknown = { posture: "opaque-or-unknown", cause: "U", scoringDisposition: "bounded-uncertainty" };

  it.each(["privileged-internal-pricing", "single-source-or-laggy"] as const)("bounds %s until replaced", (tier) => {
    const profile = { ...internalPriceMeta().oracleRisk!, tier };
    const score = quality(tier);
    for (const clock of [end - 1, end]) {
      const { oracle, control } = evaluate(profile, clock);
      expect(oracle.lapsedAdverseTier).toBeUndefined();
      expect(oracleComponent(control)).toMatchObject({ posture: tier, score, cause: null });
    }
    const { oracle, control, trace, facts } = evaluate(profile, end + 1);
    expect(oracle).toMatchObject({ status: { observationState: "stale" }, tier: null, lapsedAdverseTier: tier, branches: [] });
    expect(oracleComponent(control)).toMatchObject({ ...unknown, score, binding: true, causeGapIds: expect.arrayContaining(oracle.status.gapIds) });
    expect(control.structuralFailures.some((f) => f.kind === "weak-oracle-branch")).toBe(false);
    expect(trace.unresolvedFacts).toContainEqual(expect.objectContaining({
      code: "unreviewed-oracle-profile", reason: expect.stringContaining("last adverse tier"), scoringDisposition: "bounded-uncertainty",
    }));
    const review = facts.assets[0]!.economicControlReview;
    const valid = (patch: object) => V9EconomicControlReviewV2Schema.safeParse({ ...review, oracle: { ...oracle, ...patch } }).success;
    expect(valid({})).toBe(true);
    expect(valid({ lapsedAdverseTier: "standard-external" })).toBe(false);
    profile.reviewedAt = profile.branchApplicability!.reviewedAt = "1971-01-01";
    const fresh = evaluate({ ...profile, tier: "standard-external" }, end + 1);
    expect(valid(fresh.oracle)).toBe(false);
    expect(oracleComponent(fresh.control)).toMatchObject({ posture: "standard-external", score: 70 });
  });

  it("uses the effective material branch tier in both directions", () => {
    const profile = reviewedOracleMeta().oracleRisk!;
    const branch = profile.branches![0]!;
    branch.debtSharePct = 100;
    branch.tier = "single-source-or-laggy";
    expect(oracleComponent(evaluate(profile, end + 1).control)).toMatchObject({ ...unknown, score: 45 });
    profile.tier = branch.tier;
    branch.tier = "standard-external";
    expect(oracleComponent(evaluate(profile, end + 1).control)).toMatchObject({ ...unknown, score: unknownQuality("control", "U") });
  });

  it("keeps the last effective adverse tier through staggered path and profile expiries", () => {
    const profile = lendingProfile();
    profile.reviewedAt = "1970-01-03";
    const branch = profile.branches![0]!;
    branch.debtSharePct = 100;
    branch.tier = "single-source-or-laggy";
    profile.paths![0]!.applicability!.reviewedAt = "1970-01-02";
    profile.paths![1] = path("nav", "top-level-only", morphoVault);
    const day = 86_400;
    const branchEnd = end + day;
    const afterProfile = branchEnd + day + 1;
    const before = evaluate(profile, branchEnd);
    expect(before.oracle.knownPathTier).toBe(branch.tier);
    expect(before.oracle.lapsedAdverseTier).toBeUndefined();
    expect(before.control.score).toBe(45);
    for (const clock of [branchEnd + 1, afterProfile]) {
      const { oracle, control } = evaluate(profile, clock);
      expect(control.score).toBe(45);
      expect(oracle.lapsedAdverseTier).toBe(branch.tier);
      expect(oracleComponent(control)).toMatchObject({ ...unknown, score: 45 });
    }
    // A shared deadline never exposed the branch alone.
    const borrower = profile.paths![0]!.applicability!;
    borrower.reviewedAt = "1970-01-01";
    expect(evaluate(profile, afterProfile).oracle.lapsedAdverseTier).toBeUndefined();
    // A favorable borrower lapse cannot erase a previously binding top-level tier.
    borrower.reviewedAt = "1970-01-02";
    profile.tier = "privileged-internal-pricing";
    branch.tier = "standard-external";
    expect(evaluate(profile, afterProfile).oracle.lapsedAdverseTier).toBe(profile.tier);
  });

  it("bounds separately expired applicability until an exemption supersedes it", () => {
    const profile = internalPriceMeta().oracleRisk!;
    profile.reviewedAt = "1971-01-01";
    expect(oracleComponent(evaluate(profile, end + 1).control)).toMatchObject({ ...unknown, score: 45 });
    profile.paths = [path("feed", "top-level-only", morphoCore)];
    const { oracle, control } = evaluate(profile, end + 1);
    expect(oracle.status.applicability.state).toBe("unresolved");
    expect(oracleComponent(control)).toMatchObject({ ...unknown, score: 45 });
    profile.paths = [allocationPath()];
    profile.paths[0]!.applicability!.reviewedAt = profile.reviewedAt;
    expect(oracleComponent(evaluate(profile, end + 1).control)).toBeUndefined();
  });

  it("never infers adverse history from absent, unresolved, favorable, invalid or savings-rate reviews", () => {
    const meta = internalPriceMeta();
    const profile = meta.oracleRisk!;
    const compile = (patch: Partial<OracleRiskProfile>) => adaptOracleReview(
      { ...meta, oracleRisk: { ...profile, ...patch } }, "cdp", new ReviewEvidenceBuilder(meta.id, end + 1), end + 1,
    );
    for (const patch of [{ reviewedAt: undefined }, { reviewer: undefined }, { sources: undefined }, { confidence: "limited" },
      { reviewedAt: "1970-02-30" }, { tier: "opaque-or-unknown" }, { tier: "oracleless" }, { paths: [allocationPath()] }] satisfies Partial<OracleRiskProfile>[]) {
      expect(compile(patch).lapsedAdverseTier).toBeUndefined();
    }
    expect(() => compile({ reviewedAt: "invalid" })).toThrow(/invalid review date/);
    expect(() => compile({ reviewedAt: "1972-01-01" })).toThrow(/later than the scoring clock/);
    meta.variantKind = "savings-passthrough";
    expect(compile({}).lapsedAdverseTier).toBeUndefined();
    const paths = [path("rate", "top-level-only", morphoCore)];
    expect(compile({ paths }).lapsedAdverseTier).toBeUndefined();
    paths[0]!.pricingAuthority = "external-price";
    expect(compile({ paths }).lapsedAdverseTier).toBe(profile.tier);
  });

  it("keeps a current fund NAV independent of a stale liquidation disposition", () => {
    const meta = internalPriceMeta();
    meta.mechanismArchetype = "tbill";
    const { oracle, facts } = evaluate({ ...meta.oracleRisk!, reviewedAt: "1971-01-01" }, end + 1, meta);
    expect(oracle).toMatchObject({ status: { observationState: "known" }, tier: "privileged-internal-pricing" });
    expect(facts.assets[0]!.evidence.some((e) => e.sourceId === "stablecoin-meta.oracle-risk-applicability")).toBe(false);
  });
});

describe("reviewed per-path oracle applicability", { timeout: V9_EVALUATION_TEST_TIMEOUT_MS }, () => {
  it.each([
    { reviewedAt: "2026-10-07", exempt: true },
    { reviewedAt: "2020-01-01", exempt: false },
  ])("admits aggregate oracle applicability independently at $reviewedAt", ({ reviewedAt, exempt }) => {
    const clockSec = Date.parse("2026-10-09T12:00:00Z") / 1000;
    const profile = internalPriceMeta().oracleRisk!;
    profile.reviewedAt = "2026-10-08";
    profile.tier = "single-source-or-laggy";
    profile.branchApplicability = {
      disposition: "not-applicable", reviewedAt, reviewer: "Applicability reviewer",
      rationale: "The reviewed mechanism has no price-sensitive authority.",
      sources: [{ label: "Applicability proof", url: "https://example.com/applicability" }],
    };
    const { extension, facts, oracle, control } = evaluate(profile, clockSec);
    expect(extension.assets[0]!.admissionQuarantine).toBeUndefined();
    expect(oracle.status.applicability.state === "not-applicable").toBe(exempt);
    expect(oracle.status.observationState).toBe(exempt ? "known" : "stale");
    const applicabilityEvidence = extension.assets[0]!.researchEvidence
      .find((row) => row.sourceId === "stablecoin-meta.oracle-risk-applicability")!;
    expect(applicabilityEvidence).toMatchObject({
      observedAtSec: Date.parse(`${reviewedAt}T00:00:00Z`) / 1000,
      url: "https://example.com/applicability",
      maxAgeSec: policy.evidence.evidenceExpiry.reviewedResearchMaxAgeSec,
    });
    expect(facts.assets[0]!.evidence).toContainEqual(expect.objectContaining({
      sourceId: applicabilityEvidence.sourceId, contentSha256: applicabilityEvidence.contentSha256,
      sourceGenerationId: extension.sources.researchOverlays.generationId,
      observedAtSec: applicabilityEvidence.observedAtSec,
    }));
    expect(control.components.filter((component) => component.kind === "oracle").length).toBe(exempt ? 0 : 1);
  });

  it("rejects a future aggregate exemption despite a current parent profile", () => {
    const profile = internalPriceMeta().oracleRisk!;
    profile.reviewedAt = "2026-10-08";
    profile.branchApplicability = { ...profile.branchApplicability!, disposition: "not-applicable", reviewedAt: "2027-01-01" };
    const { extension, oracle, control } = evaluate(profile, Date.parse("2026-10-09T12:00:00Z") / 1000);
    expect(extension.assets[0]!.admissionQuarantine).toMatchObject({
      code: "fact-build-failed", message: expect.stringContaining("later than the scoring clock"),
    });
    expect(oracle.status.applicability.state).not.toBe("not-applicable");
    expect(control.score).toBeNull();
  });

  it("does not apply a stale aggregate exemption when explicit applicable paths are current", () => {
    const profile = internalPriceMeta().oracleRisk!;
    profile.tier = "standard-external";
    profile.paths = [path("core", "top-level-only", morphoCore)];
    profile.branchApplicability = { ...profile.branchApplicability!, disposition: "not-applicable", reviewedAt: "1960-01-01" };
    const { oracle, control } = evaluate(profile);
    expect(oracle.status.applicability.state).not.toBe("not-applicable");
    expect(oracleComponent(control)).toMatchObject({ posture: "standard-external", score: 70 });
  });
  it("scores only the price-sensitive Core market in a mixed allocation inventory", () => {
    const { oracle, control } = evaluate(lendingProfile());
    expect(oracle.paths).toContainEqual(expect.objectContaining({ id: "allocation", applicability: expect.objectContaining({ state: "not-applicable" }) }));
    expect(control.components.filter((component) => component.kind === "oracle")).toEqual([
      expect.objectContaining({ posture: "standard-external", score: 70, binding: true }),
    ]);
    expect(oracleReasons(control)).toEqual([]);
  });

  it("keeps Core's genuine feed gap binding without inventing allocation-liquidation gaps", () => {
    const profile = lendingProfile();
    delete profile.branches![0]!.feeds;
    const { control, trace } = evaluate(profile);
    expect(oracleReasons(control)).toEqual([
      expect.objectContaining({ code: "incomplete-oracle-liquidation-branch", path: expect.stringContaining("oracle:feed") }),
    ]);
    expect(oracleComponent(control)).toMatchObject({ posture: "standard-external", score: 70 });
    expect(trace.caps.map((cap) => cap.kind)).not.toContain("reason:incomplete-oracle-liquidation-branch");
  });

  it("does not score an evidenced allocation-only path or emit incomplete-liquidation reasons", () => {
    const profile = internalPriceMeta().oracleRisk!;
    profile.paths = [allocationPath()];
    const { control } = evaluate(profile);
    expect(control.components.filter((component) => component.kind === "oracle")).toEqual([]);
    expect(oracleReasons(control)).toEqual([]);
  });

  it("keeps a newly authored but unreviewed facilitator unknown", () => {
    const profile = lendingProfile();
    const unreviewed = allocationPath();
    unreviewed.id = "new-facilitator";
    unreviewed.address = morphoVault;
    delete unreviewed.applicability;
    profile.paths!.push(unreviewed);
    const { oracle, control, trace } = evaluate(profile);
    expect(oracle.status.applicability.state).toBe("unresolved");
    expect(oracle.paths).toContainEqual(expect.objectContaining({ id: "new-facilitator", observationState: "missing" }));
    expect(oracleReasons(control)).toContainEqual(expect.objectContaining({ code: "unresolved-oracle-branch-applicability" }));
    expect(oracleComponent(control)).toMatchObject({
      posture: "opaque-or-unknown", score: unknownQuality("control", "U"),
    });
    expect(trace.caps.map((cap) => cap.kind)).not.toContain("reason:unresolved-oracle-branch-applicability");
  });

  it("prices unresolved opaque topology without measured danger and retains its scoped gap", () => {
    const profile = internalPriceMeta().oracleRisk!;
    profile.tier = "opaque-or-unknown";
    profile.paths = [path("opaque-minter", "top-level-only", directMinter)];
    const { control, trace } = evaluate(profile);
    expect(oracleComponent(control)).toMatchObject({
      posture: "opaque-or-unknown", score: unknownQuality("control", "U"),
    });
    expect(control.structuralFailures.filter((failure) => failure.kind === "weak-oracle-branch")).toEqual([]);
    expect(trace.adverseAttribution.filter((item) => item.path.startsWith("structural:weak-oracle-branch"))).toEqual([]);
    expect(trace.finalGrade).not.toBe("F");
    expect(trace.unresolvedFacts).toContainEqual(expect.objectContaining({
      sourceGapId: "alpha:gap:economic-control:oracle::tier",
      responsibility: "unresearched", cause: "U", scoringDisposition: "bounded-uncertainty",
    }));
    expect(trace.caps.filter((cap) => cap.kind.startsWith("signal:weak-oracle-branch"))).toEqual([]);
  });

  it("retains measured adverse attribution for verified owner-set pricing", () => {
    const profile = internalPriceMeta().oracleRisk!;
    profile.tier = "single-source-or-laggy";
    profile.paths = [path("owner-set-minter", "top-level-only", directMinter)];
    const { control, trace } = evaluate(profile);
    expect(oracleComponent(control)).toMatchObject({
      posture: "single-source-or-laggy", score: 45,
    });
    expect(trace.adverseAttribution).toContainEqual(expect.objectContaining({
      path: "structural:weak-oracle-branch:high", responsibility: "measured-adverse",
    }));
  });

  it.each([
    { tier: "single-source-or-laggy" as const, lending: false },
    { tier: "opaque-or-unknown" as const, lending: false },
    { tier: "single-source-or-laggy" as const, lending: true },
    { tier: "opaque-or-unknown" as const, lending: true },
  ])("retains verified $tier evidence alongside an unresolved sibling (lending=$lending)", ({ tier, lending }) => {
    const profile = lending ? lendingProfile() : internalPriceMeta().oracleRisk!;
    profile.tier = tier;
    if (lending) profile.branches![0]!.tier = tier;
    profile.paths = [path("known", lending ? "branches-required" : "top-level-only", directMinter)];
    const before = evaluate(profile);
    profile.paths.push({ id: "unknown", chain: "base", address: "0x5555555555555555555555555555555555555555", pricingAuthority: "unknown" });
    const after = evaluate(profile);
    const weakSignals = (result: V9EconomicControlResult) => result.structuralFailures.filter((signal) => signal.kind === "weak-oracle-branch");
    expect(weakSignals(after.control)).toEqual(weakSignals(before.control));
    expect(weakSignals(after.control)).toHaveLength(tier === "opaque-or-unknown" ? 0 : 1);
    expect(oracleReasons(after.control)).toContainEqual(expect.objectContaining({ code: "unresolved-oracle-branch-applicability" }));
    expect(after.control.score).toBeLessThanOrEqual(before.control.score!);
    const unknownProfile = internalPriceMeta().oracleRisk!;
    unknownProfile.tier = tier;
    unknownProfile.paths = [profile.paths[1]!];
    const unknownOnly = evaluate(unknownProfile);
    expect(weakSignals(unknownOnly.control)).toEqual([]);
  });

  it("keeps internal-price direct issuance applicable without borrower liquidation", () => {
    const profile = internalPriceMeta().oracleRisk!;
    profile.paths = [path("internal-direct-minter", "top-level-only", directMinter), allocationPath()];
    const { oracle, control } = evaluate(profile);
    expect(oracle.liquidationBranchesApplicable).toBe(false);
    expect(oracleComponent(control)).toMatchObject({ posture: "privileged-internal-pricing", score: 45, binding: true });
    expect(oracleReasons(control)).toEqual([]);
  });
  it("does not let measured lending-market shares erase an applicable internal-price direct minter", () => {
    const profile = lendingProfile();
    profile.tier = "privileged-internal-pricing";
    profile.branches![0]!.debtSharePct = 100;
    profile.paths!.push(path("internal-direct-minter", "top-level-only", directMinter));
    const { control } = evaluate(profile);
    expect(oracleComponent(control)).toMatchObject({ posture: "privileged-internal-pricing", score: 45, binding: true });
    expect(oracleReasons(control)).toEqual([]);

    profile.reviewedAt = profile.paths![0]!.applicability!.reviewedAt = "1971-01-01";
    const after = evaluate(profile, policy.evidence.evidenceExpiry.reviewedResearchMaxAgeSec + 1);
    expect(after.oracle.knownPathTier).toBe("standard-external");
    expect(oracleComponent(after.control)).toMatchObject({ posture: "opaque-or-unknown", score: 45, cause: "U" });
  });


  it("does not exempt a non-verified allocation review", () => {
    const profile = lendingProfile();
    profile.paths![1]!.applicability!.confidence = "limited";
    const { control } = evaluate(profile);
    expect(oracleComponent(control)).toMatchObject({
      posture: "opaque-or-unknown", score: unknownQuality("control", "U"),
    });
    expect(oracleReasons(control)).toContainEqual(expect.objectContaining({ code: "unresolved-oracle-branch-applicability" }));
  });
});

describe("structured savings-rate authority classification", () => {
  it.each([
    { variantKind: "savings-passthrough" as const, tier: "privileged-internal-pricing" as const, classified: true },
    { variantKind: "strategy-vault" as const, tier: "privileged-internal-pricing" as const, classified: false },
    { variantKind: "savings-passthrough" as const, tier: "single-source-or-laggy" as const, classified: false },
  ])("classifies only savings conversion authority: $variantKind / $tier", ({ variantKind, tier, classified }) => {
    const meta = internalPriceMeta();
    meta.variantKind = variantKind;
    meta.oracleRisk!.tier = tier;
    const result = compileOracle(meta);
    expect(result.pricingKind).toBe(classified ? "savings-rate" : undefined);
    expect(result.status.observationState).toBe("known");
    expect(result.tier).toBe(tier);
  });

  it("binds missing savings-setter uncertainty to a compiled causal gap", () => {
    const meta = reviewedOracleMeta();
    meta.variantKind = "savings-passthrough";
    meta.oracleRisk = internalPriceMeta().oracleRisk;
    meta.mintAuthority = {
      mintPath: "wrapped-or-variant-inherited", authorityPosture: "none-resolved-mint",
      confidence: "verified", summary: "Immutable deposit-only savings shares.",
      upgradeability: { model: "immutable", canChangeMintLogic: false, sources },
      controls: [], economicCapSemantics: "bounded", reconciliation: "not-applicable", supervision: "none",
      review: { reviewedAt: "1970-01-01", reviewer: "Fixture reviewer", sources,
        evidence: "The immutable share token has no privileged share minter or upgrade authority." },
    };
    const { oracle, control } = evaluate(meta.oracleRisk!, undefined, meta);
    const authority = oracle.factorStatuses!.authority!;
    expect(authority.observationState).toBe("missing");
    expect(authority.gapIds).not.toEqual([]);
    expect(control.components).toContainEqual(expect.objectContaining({
      componentKey: "mint:savings-rate", score: 60, cause: "U", causeGapIds: authority.gapIds,
    }));
  });

  it("keeps liquidation feeds and unresolved applicability out of the savings-rate lane", () => {
    const meta = reviewedOracleMeta();
    meta.variantKind = "savings-passthrough";
    meta.oracleRisk!.tier = "privileged-internal-pricing";
    expect(compileOracle(meta).pricingKind).toBeUndefined();
    const internal = internalPriceMeta();
    internal.variantKind = "savings-passthrough";
    delete internal.oracleRisk!.branchApplicability;
    expect(compileOracle(internal).pricingKind).toBeUndefined();
  });
});

describe("issuer-administered fund NAV pricing", () => {
  const clockSec = Date.parse("2026-10-22T12:00:00Z") / 1000;
  const compile = (meta: V9ExtensionRegistryMeta, archetype: string) =>
    adaptOracleReview(meta, archetype, new ReviewEvidenceBuilder(meta.id, clockSec), clockSec);

  it.each(["tbill", "rwa-credit-fund", "ucits-trs-fund"])(
    "requires a pricing review on %s even without a liquidation oracle", (archetype) => {
      const meta = reviewedOracleMeta("2026-10-20");
      delete meta.oracleRisk;
      expect(compile(meta, archetype)).toMatchObject({
        status: { applicability: { state: "required" }, observationState: "missing" },
        tier: null, liquidationBranchesApplicable: false, branches: [],
      });
      expect(unknownQuality("control", "U")).toBe(60);
    },
  );

  it.each(["privileged-internal-pricing", "single-source-or-laggy", "standard-external"] as const)(
    "retains the measured %s finding, independently of the fund's relay or liquidation census", (tier) => {
      const meta = internalPriceMeta();
      meta.oracleRisk!.reviewedAt = "2026-10-20";
      meta.oracleRisk!.tier = tier;
      meta.oracleRisk!.branchApplicability!.disposition = "not-applicable";
      for (const archetype of ["tbill", "rwa-credit-fund", "ucits-trs-fund"]) {
        expect(compile(meta, archetype)).toMatchObject({
          status: { applicability: { state: "required" }, observationState: "known" },
          tier, liquidationBranchesApplicable: false, branches: [],
        });
      }
    },
  );

  it("does not promote an expired NAV review into either an exemption or measured risk", () => {
    const meta = internalPriceMeta();
    meta.oracleRisk!.reviewedAt = "2020-01-01";
    expect(compile(meta, "tbill")).toMatchObject({
      status: { applicability: { state: "required" }, observationState: "stale" }, tier: null,
    });
  });

  it("does not use a cash/commodity exemption for an explicitly NAV-priced claim", () => {
    const meta = reviewedOracleMeta("2026-10-20");
    delete meta.oracleRisk;
    meta.flags = { ...meta.flags!, navToken: true };
    expect(compile(meta, "commodity-claim").status).toMatchObject({
      applicability: { state: "required" }, observationState: "missing",
    });
  });
});

const lenderAssetId = "kpkusdcprime-kpk";
const lenderClock = 100000;

function morphoFixture(weakAssets = "999", clockSec = lenderClock) {
  const reviewedAt = new Date(clockSec * 1000).toISOString().slice(0, 10);
  const meta = reviewedOracleMeta(reviewedAt);
  meta.id = lenderAssetId;
  const profile = meta.oracleRisk!;
  profile.tier = "single-source-or-laggy";
  const template = profile.branches![0]!;
  profile.branches = ["a", "b"].map((digit) => ({
    ...template, id: `market-${digit.repeat(64)}`,
    tier: digit === "a" ? "standard-external" as const : "single-source-or-laggy" as const,
    debtSharePct: digit === "a" ? 99 : 1,
  }));
  profile.paths = [
    path("vault-nav", "top-level-only", morphoVault),
    ...borrowerPaths(profile.branches),
  ];
  for (const oraclePath of profile.paths) oraclePath.applicability!.reviewedAt = reviewedAt;
  const amounts = ["99001", weakAssets];
  const total = amounts.reduce((sum, amount) => sum + BigInt(amount), 0n).toString();
  const payload = lenderBook(amounts.map((amount, i) => ({
    ...lenderClaim(i === 0 ? "a" : "b", amount), adapter: morphoCore, marketLastUpdateSec: clockSec - 100,
  })), total);
  const deployment = payload.deployments[0]!;
  payload.acquiredAtSec = deployment.pin.timestampSec = clockSec - 100;
  deployment.codeHashes = { [morphoVault]: marketWord("b") };
  deployment.selectorsRead = ["totalAssets()"];
  const book = canonicalizeLenderBookObservation({ ...payload, ...deriveLenderBookObservationIdentity(payload) });
  return { meta, profile, book };
}

function compileOracle(meta: V9ExtensionRegistryMeta, book?: LenderBookObservation) {
  return adaptOracleReview(meta, "cdp", new ReviewEvidenceBuilder(meta.id, lenderClock), lenderClock, book);
}

describe("admitted Morpho share-accounting oracle exception", { timeout: V9_EVALUATION_TEST_TIMEOUT_MS }, () => {
  it("bypasses only matching known vault-nav while retaining paths and all five kind obligations", () => {
    const { meta, profile, book } = morphoFixture();
    const result = compileOracle(meta, book);
    expect(result.tier).toBe("standard-external");
    expect(result).not.toHaveProperty("subMaterialWeakBand");
    expect(result.paths).toHaveLength(3);
    expect(result.paths).toContainEqual(expect.objectContaining({ id: "vault-nav", observationState: "known" }));
    expect(result.branches).toHaveLength(5);
    delete profile.branches![1]!.backstop;
    const incomplete = compileOracle(meta, book);
    expect(incomplete.tier).toBe("standard-external");
    expect(incomplete.branches.find((branch) => branch.branch === "backstop")!.status.observationState).toBe("missing");
    expect(profile.branches![1]!.debtSharePct).toBe(1);
  });

  it.each(["wrong-root", "unrelated-top-level", "unresolved", "wrong-path-id"] as const)(
    "retains the aggregate tier for %s instead of erasing accounting evidence", (change) => {
      const { meta, profile, book } = morphoFixture();
      if (change === "wrong-root") profile.paths![0]!.address = morphoCore;
      if (change === "unrelated-top-level") profile.paths!.push(path("direct-minter", "top-level-only", morphoCore));
      if (change === "unresolved") delete profile.paths![0]!.applicability;
      if (change === "wrong-path-id") profile.paths![0]!.id = "unrelated-accounting";
      expect(compileOracle(meta, book).tier).toBe("single-source-or-laggy");
    },
  );

  it.each(["missing", "stale", "unreconciled", "future", "bad-digest", "unavailable"] as const)(
    "retains the old tier for a %s book", (failure) => {
      const { meta, book } = morphoFixture();
      let input: LenderBookObservation | undefined = book;
      if (failure === "missing") input = undefined;
      else if (failure === "unavailable") input = {
        schemaVersion: 1, status: "unavailable", assetId: lenderAssetId,
        acquiredAtSec: lenderClock - 100, maxAgeSec: 28800, contentSha256: "a".repeat(64),
        sourceGenerationId: "failed", reason: "rpc-unavailable", failedDeploymentKey: null, deployments: null,
      };
      else if (book.status === "ok") {
        if (failure === "stale") {
          book.acquiredAtSec = book.deployments[0]!.pin.timestampSec = lenderClock - 28801;
          for (const market of book.deployments[0]!.markets) market.marketLastUpdateSec = lenderClock - 28801;
        }
        if (failure === "future") book.acquiredAtSec = lenderClock + 1;
        if (failure === "unreconciled") book.deployments[0]!.reconciliationResidualRaw = "1";
        if (failure !== "bad-digest") Object.assign(book, deriveLenderBookObservationIdentity(book));
      }
      if (failure === "bad-digest") book.contentSha256 = "f".repeat(64);
      expect(compileOracle(meta, input).tier).toBe("single-source-or-laggy");
    },
  );

  it("admits the older pin/acquisition clock at 28800 seconds but not 28801", () => {
    const { meta, book } = morphoFixture();
    if (book.status !== "ok") throw new Error("Expected complete fixture");
    book.deployments[0]!.pin.timestampSec = lenderClock - 28800;
    for (const market of book.deployments[0]!.markets) market.marketLastUpdateSec = lenderClock - 28800;
    Object.assign(book, deriveLenderBookObservationIdentity(book));
    expect(compileOracle(meta, book).tier).toBe("standard-external");
    book.deployments[0]!.pin.timestampSec -= 1;
    for (const market of book.deployments[0]!.markets) market.marketLastUpdateSec -= 1;
    Object.assign(book, deriveLenderBookObservationIdentity(book));
    expect(compileOracle(meta, book).tier).toBe("single-source-or-laggy");
  });

  it("does not activate the NAV exception for a non-Morpho asset or an absent reviewed profile", () => {
    const { meta, book } = morphoFixture();
    meta.id = "alpha";
    expect(compileOracle(meta, book).tier).toBe("single-source-or-laggy");
    delete meta.oracleRisk;
    expect(compileOracle(meta, book)).toMatchObject({ tier: null, status: { observationState: "missing" } });
  });

  it("retains the pre-v10.19 aggregate and diagnoses a newly funded unreviewed market without changing reviewed kind obligations", () => {
    const { meta, profile, book } = morphoFixture();
    profile.branches!.pop();
    profile.paths!.pop();
    const baseline = compileOracle(meta);
    const evidence = new ReviewEvidenceBuilder(meta.id, lenderClock);
    const oracle = adaptOracleReview(meta, "cdp", evidence, lenderClock, book);
    expect(oracle.tier).toBe(baseline.tier);
    expect(oracle.status.observationState).toBe(baseline.status.observationState);
    expect(oracle.status.applicability.rationale).toBeNull();
    expect(oracle.branches).toHaveLength(5);
    expect(oracle.branches.map((branch) => branch.status.observationState))
      .toEqual(baseline.branches.map((branch) => branch.status.observationState));
    const diagnostic = evidence.finish().researchEvidence.find((item) =>
      item.sourceId === "live-reserves.morpho-lender-book-oracle-materiality-unjoined-claim-fallback");
    expect(diagnostic).toBeDefined();
  });

  it.each(["market-prefix", "bare-market", "oracle-address", "core-market-key"] as const)(
    "keeps a fully reviewed %s profile known when the materiality join succeeds", (form) => {
      const { meta, profile, book } = morphoFixture();
      if (book.status !== "ok") throw new Error("Expected complete fixture");
      book.deployments[0]!.markets[1]!.oracle = morphoCore;
      for (const [index, branch] of profile.branches!.entries()) {
        const market = book.deployments[0]!.markets[index]!;
        if (form === "bare-market") branch.id = market.marketId;
        if (form === "oracle-address") branch.id = `oracle-${market.oracle}`;
        if (form === "core-market-key") branch.id = `ethereum:${market.morpho}:${market.marketId}`;
        profile.paths![index + 1]!.branchId = branch.id;
        profile.paths![index + 1]!.address = market.oracle;
      }
      Object.assign(book, deriveLenderBookObservationIdentity(book));
      const oracle = compileOracle(meta, book);
      expect(oracle.tier).toBe("standard-external");
      expect(oracle.status.observationState).toBe("known");
      expect(oracle.status.applicability.rationale).toBeNull();
      expect(oracle.branches.every((branch) => branch.status.observationState === "known")).toBe(true);
    },
  );

  it.each(["standard-external", "privileged-internal-pricing"] as const)(
    "never makes the pre-v10.19 %s aggregate worse, including weak-tier ties", (baselineTier) => {
      const { meta, profile, book } = morphoFixture("1001");
      profile.tier = baselineTier;
      profile.branches![0]!.tier = baselineTier;
      const baseline = compileOracle(meta);
      const result = compileOracle(meta, book);
      expect(result.tier).toBe(baseline.tier);
      expect(result.status.observationState).toBe("known");
      expect(result.branches.map((branch) => branch.status.observationState))
        .toEqual(baseline.branches.map((branch) => branch.status.observationState));
    },
  );

  // Supply the smoke's frozen metadata artifact to exercise the real curated
  // cohort without committing a production capture to the test fixtures.
  it.runIf(process.env.PHAROS_ORACLE_SMOKE_METADATA != null)(
    "never worsens any admitted asset's aggregate on a frozen movers smoke book", () => {
      const observations = JSON.parse(readFileSync(process.env.PHAROS_ORACLE_SMOKE_METADATA!, "utf8")) as
        Record<string, { metadata: { lenderBookObservation: LenderBookObservation } }>;
      const admitted = Object.keys(observations).sort().map(assetId => ({ assetId }));
      const changes: { assetId: string; baseline: OracleRiskProfile["tier"] | null; candidate: OracleRiskProfile["tier"] | null }[] = [];
      let admittedBooks = 0;
      let fallbackDiagnostics = 0;
      for (const asset of admitted) {
        const book = observations[asset.assetId]!.metadata.lenderBookObservation;
        const review = JSON.parse(readFileSync(fileURLToPath(new URL(
          `../../../../shared/data/stablecoins/domains/risk-review/${asset.assetId}.json`, import.meta.url,
        )), "utf8")) as { oracleRisk?: OracleRiskProfile };
        const meta = reviewedOracleMeta(new Date(book.acquiredAtSec * 1000).toISOString().slice(0, 10));
        meta.id = asset.assetId;
        meta.oracleRisk = review.oracleRisk;
        const baseline = adaptOracleReview(meta, "cdp", new ReviewEvidenceBuilder(meta.id, book.acquiredAtSec), book.acquiredAtSec);
        const candidateEvidence = new ReviewEvidenceBuilder(meta.id, book.acquiredAtSec);
        const candidate = adaptOracleReview(meta, "cdp", candidateEvidence, book.acquiredAtSec, book);
        if (book.status === "ok") admittedBooks++;
        if (candidateEvidence.finish().researchEvidence.some((item) =>
          item.sourceId === "live-reserves.morpho-lender-book-oracle-materiality-unjoined-claim-fallback")) fallbackDiagnostics++;
        if (baseline.tier === null) expect(candidate.tier, asset.assetId).toBeNull();
        else {
          expect(candidate.tier, asset.assetId).not.toBeNull();
          if (baseline.tier !== "opaque-or-unknown") {
            expect(quality(candidate.tier!), asset.assetId).toBeGreaterThanOrEqual(quality(baseline.tier));
          }
          if (baseline.tier !== "single-source-or-laggy") expect(candidate.tier, asset.assetId).not.toBe("single-source-or-laggy");
        }
        if (baseline.tier !== candidate.tier) changes.push({ assetId: asset.assetId, baseline: baseline.tier, candidate: candidate.tier });
      }
      console.info("Frozen oracle smoke comparison:", JSON.stringify({ assets: admitted.length, admittedBooks, fallbackDiagnostics, changes }));
    },
  );

  it("passes the captured book through baseline construction without a binding excluded weak-oracle cap", () => {
    const clockSec = 1_792_000_000;
    const { meta, book } = morphoFixture("999", clockSec);
    const base = makeV9FixedInput({ assetId: lenderAssetId, clockSec });
    const fixed = normalizeFixedInput({
      ...base, baseInputGenerationId: undefined, liveReserveProvenanceMap: {
        [lenderAssetId]: { ...base.liveReserveProvenanceMap[lenderAssetId], lenderBookObservation: book },
      },
    });
    expect(fixed.baseInputGenerationId).not.toBe(base.baseInputGenerationId);
    const extension = buildSafetyScoreV9BaselineExtension(fixed, { metaById: metaMap(meta) });
    expect(extension.assets[0]!.admissionQuarantine).toBeUndefined();
    expect(extension.assets[0]!.economicControlReview!.oracle.tier).toBe("standard-external");
    const facts = compileSafetyScoreV9FactSet(fixed, extension);
    const evaluated = evaluateV9FactSet(facts, V9_CANDIDATE_POLICY_V1).assets[0]!;
    expect(evaluated.control.structuralFailures.filter((failure) => failure.kind === "weak-oracle-branch")).toEqual([]);
    expect(evaluated.trace.caps.filter((cap) => cap.kind.startsWith("signal:weak-oracle-branch"))).toEqual([]);
  });
});

const kindClockSec = Date.parse("2026-10-10T12:00:00Z") / 1000;
type KindReview = NonNullable<OracleRiskProfile["branchKindReviews"]>[number];
const independentKinds = ["collateral-parameter", "liquidation", "shutdown-bad-debt"] as const;

function kindProfile(): OracleRiskProfile {
  const value = reviewedOracleMeta("2026-10-09").oracleRisk!;
  value.confidence = "limited";
  value.branchKindReviews = independentKinds.map((kind): KindReview => ({
    kind, branchIds: ["eth"], reviewedAt: "2026-10-09", reviewer: "Independent kind reviewer",
    confidence: "verified", rationale: "Exact immutable market parameters and deployed liquidation code are independently verified.",
    sources: [{ label: "Exact deployed source", url: "https://example.com/independent-kind" }],
  }));
  return value;
}

function adaptKindProfile(value: OracleRiskProfile) {
  const evidence = new ReviewEvidenceBuilder("alpha", kindClockSec);
  const oracle = adaptOracleReview({ ...reviewedOracleMeta(), oracleRisk: OracleRiskProfileSchema.parse(value) }, "cdp", evidence, kindClockSec);
  return { oracle, evidence: evidence.finish() };
}

const parameterState = (value: OracleRiskProfile) => kindStatus(adaptKindProfile(value).oracle, "collateral-parameter").observationState;
const kindStatus = (oracle: V9EconomicControlReviewV2["oracle"], kind: string) =>
  oracle.branches.find((branch) => branch.branch === kind)!.status;

describe("independent oracle branch-kind admission", { timeout: V9_EVALUATION_TEST_TIMEOUT_MS }, () => {
  it("admits only the independently verified kinds without feed or aggregate confidence leakage", () => {
    const { oracle, evidence } = adaptKindProfile(kindProfile());
    for (const kind of independentKinds) {
      const status = kindStatus(oracle, kind);
      expect(status.observationState).toBe("known");
      expect(status.evidenceRefIds).not.toEqual([]);
      expect(evidence.researchEvidence.filter((row) => status.evidenceRefIds.includes(row.evidenceKey)))
        .toEqual(expect.arrayContaining([expect.objectContaining({ confidence: "verified", url: "https://example.com/independent-kind" })]));
    }
    expect(kindStatus(oracle, "feed").observationState).toBe("bounded-unknown");
    expect(kindStatus(oracle, "backstop").observationState).toBe("bounded-unknown");
    expect(oracle.status.observationState).toBe("bounded-unknown");
    const feedEvidence = evidence.componentEvidence.find((row) => row.componentKey === "economic-control:oracle:feed")!;
    expect(feedEvidence.evidenceKeys.some((key) => key.startsWith("stablecoin-meta.oracle-risk-kind:"))).toBe(false);
  });

  it("compiles known-kind facts without their old public gap IDs while preserving the feed gap", () => {
    const { oracle } = evaluate(kindProfile(), kindClockSec);
    for (const kind of independentKinds) {
      expect(kindStatus(oracle, kind)).toMatchObject({ observationState: "known", gapIds: [] });
    }
    expect(kindStatus(oracle, "feed")).toMatchObject({
      observationState: "bounded-unknown", gapIds: ["alpha:gap:economic-control:oracle:feed"],
    });
  });

  it.each(["limited", "unknown", "probable"] as const)("respects a kind's own %s confidence even under a verified aggregate", (confidence) => {
    const value = kindProfile();
    value.confidence = "verified";
    value.branchKindReviews![0]!.confidence = confidence;
    expect(parameterState(value))
      .toBe(confidence === "limited" ? "bounded-unknown" : confidence === "unknown" ? "missing" : "known");
  });

  it("does not let a partial reviewed census or absent datum inherit aggregate credit", () => {
    const value = kindProfile();
    value.confidence = "verified";
    value.branches!.push({ ...value.branches![0]!, id: "new-market" });
    expect(parameterState(value)).toBe("missing");
    for (const review of value.branchKindReviews!) review.branchIds.push("new-market");
    delete value.branches![1]!.collateralParameters;
    expect(parameterState(value)).toBe("missing");
    expect(kindStatus(adaptKindProfile(value).oracle, "liquidation").observationState).toBe("known");
  });

  it("checks every declared borrower branch even if its pricing applicability remains limited", () => {
    const value = kindProfile();
    value.branches!.push({ ...value.branches![0]!, id: "new-market" });
    value.paths = borrowerPaths(value.branches!);
    for (const item of value.paths) item.applicability!.reviewedAt = value.reviewedAt!;
    value.paths[0]!.address = morphoCore;
    value.paths[1]!.applicability!.confidence = "limited";
    expect(parameterState(value)).toBe("missing");
    value.branchKindReviews![0]!.branchIds.push("new-market");
    const { oracle } = adaptKindProfile(value);
    expect(kindStatus(oracle, "collateral-parameter").observationState).toBe("known");
    expect(oracle.status.applicability.state).toBe("unresolved");
  });

  it("keeps stale kind evidence stale and rejects future evidence rather than promoting it", () => {
    const value = kindProfile();
    value.branchKindReviews![0]!.reviewedAt = "2020-01-01";
    expect(parameterState(value)).toBe("stale");
    value.branchKindReviews![0]!.reviewedAt = "2027-01-01";
    expect(() => adaptKindProfile(value)).toThrow(/later than the scoring clock/);
  });

  it("admits whole-second review timestamps without erasing their independent clock", () => {
    const value = kindProfile();
    value.branchKindReviews![0]!.reviewedAt = "2026-10-10T11:59:59Z";
    const { oracle, evidence } = adaptKindProfile(value);
    expect(kindStatus(oracle, "collateral-parameter").observationState).toBe("known");
    expect(evidence.researchEvidence).toContainEqual(expect.objectContaining({
      sourceId: "stablecoin-meta.oracle-risk-kind", observedAtSec: kindClockSec - 1,
    }));
  });

  it.each(["duplicate-kind", "duplicate-branch", "duplicate-inventory", "foreign-branch", "missing-source", "missing-reviewer"])("rejects malformed %s review provenance", (defect) => {
    const value = kindProfile();
    if (defect === "duplicate-kind") value.branchKindReviews!.push(value.branchKindReviews![0]!);
    if (defect === "duplicate-branch") value.branchKindReviews![0]!.branchIds.push("eth");
    if (defect === "duplicate-inventory") value.branches!.push(value.branches![0]!);
    if (defect === "foreign-branch") value.branchKindReviews![0]!.branchIds = ["foreign"];
    if (defect === "missing-source") value.branchKindReviews![0]!.sources = [];
    if (defect === "missing-reviewer") value.branchKindReviews![0]!.reviewer = "";
    expect(OracleRiskProfileSchema.safeParse(value).success).toBe(false);
  });
});

function branch(id: string, tier: OracleRiskTier, debtSharePct?: number): OracleRiskBranch {
  return {
    id,
    label: `${id} controller`,
    tier,
    summary: `Reviewed ${id} oracle branch for the materiality fixture.`,
    ...(debtSharePct === undefined ? {} : { debtSharePct }),
  };
}

describe("deriveOracleBranchMateriality", () => {
  it.each([
    // Authored single-source-or-laggy must NOT be worsened to the opaque worst
    // branch: the lever is inactive without measured shares, so byte-held
    // multi-branch assets never move.
    ["leaves the reviewed aggregate tier untouched when no branch carries a measured share (mim-shape)", { tier: "single-source-or-laggy" }, () => [branch("weth", "opaque-or-unknown"), branch("wbtc", "single-source-or-laggy")]],
    // Material branches (>=10% or unmeasured) are all standard-external; the
    // 5-10% weak branches (tBTC/cbBTC) leave a moderate diagnostic.
    ["relaxes to the worst MATERIAL branch when weak branches are sub-material (crvUSD-shape)", { tier: "standard-external", subMaterialWeakBand: "moderate" }, () => [
      branch("wbtc", "standard-external", 50.2),
      branch("wsteth", "standard-external", 25.5),
      branch("weth", "standard-external", 5.1),
      branch("sfrxeth-v2", "standard-external"), // unmeasured -> material, but standard
      branch("tbtc", "single-source-or-laggy", 9.33),
      branch("cbbtc", "single-source-or-laggy", 5.34),
      branch("weeth", "single-source-or-laggy", 0.42),
      branch("lbtc", "single-source-or-laggy", 0),
      branch("legacy-sfrxeth", "single-source-or-laggy", 0.45),
    ]],
    ["bands a sub-material weak branch below 5% as a low diagnostic only", { tier: "standard-external", subMaterialWeakBand: "low" }, () => [branch("safe", "standard-external", 90), branch("dust", "single-source-or-laggy", 0.45)]],
  ] as const)("%s", (_title, expected, makeBranches) => {
    const branches = makeBranches();
    expect(deriveOracleBranchMateriality(branches, "single-source-or-laggy")).toEqual(expected);
  });

  it.each([
    [undefined, 70, "standard-external"], [10, 60, "single-source-or-laggy"],
  ] as const)("keeps unmeasured and threshold weak branches material (%s)", (share, safe, tier) => {
    const branches = [branch("safe", "standard-external", safe), branch("weak", "single-source-or-laggy", share)];
    expect(deriveOracleBranchMateriality(branches, tier)).toEqual({ tier: "single-source-or-laggy" });
  });

  it("retains a verified material weak branch alongside MAI-shaped opacity independently of inventory order", () => {
    const branches = [
      branch("opaque", "opaque-or-unknown", 71.72),
      branch("verified-weak", "single-source-or-laggy", 14.57),
      branch("standard", "standard-external", 13.71),
    ];
    for (const ordered of [branches, [...branches].reverse(), [branches[1]!, branches[0]!, branches[2]!]]) {
      expect(deriveOracleBranchMateriality(ordered, "opaque-or-unknown")).toEqual({
        tier: "single-source-or-laggy",
      });
    }
  });

  it.each([9.99, 10, undefined])("does not classify privileged pricing at share %s as a weak-oracle ceiling", (share) => {
    expect(deriveOracleBranchMateriality([
      branch("safe", "standard-external", 90),
      branch("internal", "privileged-internal-pricing", share),
    ], "privileged-internal-pricing")).toEqual({
      tier: share === 9.99 ? "standard-external" : "privileged-internal-pricing",
    });
  });

  it.each([9.99])("does not turn opaque sub-material topology at share %s into a measured weak branch", (share) => {
    expect(deriveOracleBranchMateriality([
      branch("safe", "standard-external", 90),
      branch("unknown", "opaque-or-unknown", share),
    ], "opaque-or-unknown")).toEqual({ tier: "standard-external" });
  });

});

function lenderClaim(digit: string, amount: string, account = morphoVault): LenderMarketObservation {
  return {
    account, adapter: null, morpho: morphoCore, marketId: marketWord(digit),
    loanToken: morphoOracle, collateralToken: morphoOracle, oracle: morphoOracle, irm: morphoCore,
    lltvRaw: "860000000000000000", supplySharesRaw: amount,
    positionBorrowSharesRaw: "0", positionCollateralRaw: "0",
    marketSupplyAssetsRaw: amount, marketSupplySharesRaw: amount,
    marketBorrowAssetsRaw: "0", marketBorrowSharesRaw: "0", marketLastUpdateSec: 100,
    marketFeeRaw: "0", includedAssetsRaw: amount,
    accruedMethod: "adapter-expected-supply-assets", collateralMode: "collateralized",
  };
}

function lenderBook(markets: LenderMarketObservation[], totalAssetsRaw = "100000"): Extract<LenderBookObservation, { status: "ok" }> {
  const included = markets.reduce((sum, market) => sum + BigInt(market.includedAssetsRaw), 0n);
  return {
    schemaVersion: 1, status: "ok", assetId: lenderAssetId, sourceGenerationId: "fixture",
    acquiredAtSec: 100, maxAgeSec: 28800, contentSha256: "a".repeat(64),
    censusScope: "complete-nav-accounted-current-book",
    deployments: [{
      chain: "ethereum", vault: morphoVault, kind: "vault-v2",
      pin: { chain: "ethereum", number: 1, hash: marketWord("a"), timestampSec: 100, finality: "finalized" },
      loanToken: morphoOracle, loanDecimals: 6, totalAssetsRaw, totalSupplyRaw: totalAssetsRaw,
      idleAssetsRaw: (BigInt(totalAssetsRaw) - included).toString(), reconciledAssetsRaw: totalAssetsRaw,
      reconciliationResidualRaw: "0", codeHashes: {}, selectorsRead: [], markets,
    }],
  };
}

function morphoBranches() {
  return [
    branch(`market-${marketWord("a").slice(2)}`, "standard-external"),
    branch(`market-${marketWord("b").slice(2)}`, "single-source-or-laggy"),
  ];
}

function borrowerPaths(branches: OracleRiskBranch[]): NonNullable<OracleRiskProfile["paths"]> {
  return branches.map(({ id }) => ({ ...path(id, "branches-required", morphoOracle), branchId: id }));
}

function navTier(branches: OracleRiskBranch[], tier: OracleRiskTier,
  book: ReturnType<typeof lenderBook>, paths = borrowerPaths(branches)) {
  return deriveMorphoOracleBranchMateriality(branches, tier, book, paths);
}

describe("Morpho lender NAV branch materiality", () => {
  it.each(["market-prefix", "bare-market", "oracle-address", "core-market-key"] as const)(
    "joins the reviewed %s identity without changing borrower evidence", (form) => {
      const branches = morphoBranches();
      const claims = [lenderClaim("a", "90000"), lenderClaim("b", "999")];
      claims[1]!.oracle = morphoCore;
      for (const [index, row] of branches.entries()) {
        const claim = claims[index]!;
        if (form === "bare-market") row.id = claim.marketId;
        if (form === "oracle-address") row.id = `oracle-${claim.oracle}`;
        if (form === "core-market-key") row.id = lenderOracleBranchKey("ethereum", claim.morpho, claim.marketId);
      }
      const paths = borrowerPaths(branches).map((path, index) => ({ ...path, address: claims[index]!.oracle }));
      const originalBranches = structuredClone(branches);
      expect(navTier(branches, "single-source-or-laggy", lenderBook(claims), paths))
        .toEqual({ tier: "standard-external", missingBranch: false });
      expect(branches).toEqual(originalBranches);
    },
  );

  it("joins checksum-case oracle IDs through the exact chain-local observed oracle path", () => {
    const claim = lenderClaim("a", "90000");
    claim.oracle = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
    const branches = [branch(`oracle-${claim.oracle.toUpperCase()}`, "standard-external")];
    const paths = borrowerPaths(branches).map((path) => ({ ...path, address: claim.oracle.toUpperCase() }));
    expect(navTier(branches, "opaque-or-unknown", lenderBook([claim]), paths))
      .toEqual({ tier: "standard-external", missingBranch: false });
  });

  it("shares an oracle-address review across distinct markets without inventing an unreviewed feed", () => {
    const branches = [branch(`oracle-${morphoOracle}`, "standard-external")];
    expect(navTier(branches, "opaque-or-unknown",
      lenderBook([lenderClaim("a", "50000"), lenderClaim("b", "50000")])))
      .toEqual({ tier: "standard-external", missingBranch: false });
  });

  it.each(["wrong-address", "wrong-chain", "wrong-branch-chain", "wrong-disposition", "duplicate-review"] as const)(
    "diagnoses %s instead of assigning a new opaque tier or excluding unmatched exposure", (failure) => {
      const branches = [branch(`oracle-${morphoOracle}`, "standard-external")];
      const paths = borrowerPaths(branches);
      if (failure === "wrong-address") paths[0]!.address = morphoCore;
      if (failure === "wrong-chain") paths[0]!.chain = "base";
      if (failure === "wrong-branch-chain") branches[0]!.chains = ["base"];
      if (failure === "wrong-disposition") paths[0]!.applicability!.disposition = "top-level-only";
      if (failure === "duplicate-review") branches.push({ ...branches[0]! });
      expect(navTier(branches, "standard-external",
        lenderBook([lenderClaim("a", "1")]), paths))
        .toEqual({ tier: "standard-external", missingBranch: true });
    },
  );

  it("uses core-qualified keys to distinguish the same market hash on different cores", () => {
    const claims = [lenderClaim("a", "90000"), { ...lenderClaim("a", "999"), morpho: morphoOracle }];
    const branches = claims.map((claim, index) => branch(
      lenderOracleBranchKey("ethereum", claim.morpho, claim.marketId),
      index === 0 ? "standard-external" : "single-source-or-laggy",
    ));
    expect(navTier(branches, "single-source-or-laggy", lenderBook(claims)))
      .toEqual({ tier: "standard-external", missingBranch: false });
  });

  it.each(["market-prefix", "oracle-address"] as const)("retains the reviewed aggregate for ambiguous %s cores", (form) => {
    const branches = [branch(form === "oracle-address" ? `oracle-${morphoOracle}` : `market-${marketWord("a").slice(2)}`,
      "single-source-or-laggy")];
    const claims = [lenderClaim("a", "90000"), { ...lenderClaim("a", "999"), morpho: morphoOracle }];
    expect(navTier(branches, "single-source-or-laggy", lenderBook(claims)))
      .toEqual({ tier: "single-source-or-laggy", missingBranch: true });
  });

  it.each(["0", "1"])("only positive unjoined NAV disables dust relief (%s)", (value) => {
    const book = lenderBook([lenderClaim("a", "90000"), lenderClaim("b", "999"), lenderClaim("c", value)]);
    expect(navTier(morphoBranches(), "single-source-or-laggy", book)).toEqual({
      tier: value === "0" ? "standard-external" : "single-source-or-laggy", missingBranch: value !== "0",
    });
  });

  it("retains the aggregate when accounts report conflicting oracle identities for one core/market", () => {
    const branches = morphoBranches();
    const claims = [lenderClaim("a", "90000"), lenderClaim("b", "500"),
      { ...lenderClaim("b", "499", morphoCore), oracle: morphoCore }];
    expect(navTier(branches, "single-source-or-laggy", lenderBook(claims)))
      .toEqual({ tier: "single-source-or-laggy", missingBranch: true });
  });

  it.each([
    ["999", "standard-external"],
    ["1000", "single-source-or-laggy"],
  ] as const)("compares %s raw assets against NAV with the inclusive exact 1%% boundary", (amount, tier) => {
    const branches = morphoBranches();
    const result = navTier(branches, "single-source-or-laggy",
      lenderBook([lenderClaim("a", "50000"), lenderClaim("b", amount)]));
    expect(result).toEqual({ tier, missingBranch: false });
    expect(result).not.toHaveProperty("subMaterialWeakBand");
    expect(branches[1]).not.toHaveProperty("debtSharePct");
  });

  it.each([["1999", "standard-external"], ["2000", "single-source-or-laggy"]] as const)(
    "uses measured realAssets NAV for capped VaultV2 books at %s raw assets", (amount, tier) => {
      const branches = morphoBranches();
      const book = lenderBook([lenderClaim("a", "90000"), lenderClaim("b", amount)]);
      const deployment = book.deployments[0]!;
      deployment.realAssetsRaw = "200000";
      deployment.undistributedAssetsRaw = "100000";
      deployment.idleAssetsRaw = (200000n - 90000n - BigInt(amount)).toString();
      deployment.reconciledAssetsRaw = "200000";
      expect(navTier(branches, "single-source-or-laggy", book))
        .toEqual({ tier, missingBranch: false });
    },
  );

  it("retains a semantic-only review with no path identity rather than inventing a match", () => {
    const branches = [branch("rlusd-wbtc-86", "standard-external")];
    expect(navTier(branches, "standard-external",
      lenderBook([lenderClaim("a", "90000")]), []))
      .toEqual({ tier: "standard-external", missingBranch: true });
  });

  it("aggregates accounts of the same core/market before thresholding", () => {
    const branches = morphoBranches();
    expect(navTier(branches, "single-source-or-laggy",
      lenderBook([lenderClaim("a", "90000"), lenderClaim("b", "600"),
        lenderClaim("b", "600", directMinter)])))
      .toEqual({ tier: "single-source-or-laggy", missingBranch: false });
  });

  it("takes the worst material tier per deployment without merging cross-chain positions", () => {
    const branches = morphoBranches();
    const book = lenderBook([lenderClaim("a", "90000"), lenderClaim("b", "600")]);
    book.deployments.push({ ...book.deployments[0]!, chain: "base",
      pin: { ...book.deployments[0]!.pin, chain: "base" } });
    const paths = borrowerPaths(branches);
    expect(navTier(branches, "single-source-or-laggy", book,
      [...paths, ...paths.map((path) => ({ ...path, id: `base:${path.id}`, chain: "base" }))]))
      .toEqual({ tier: "standard-external", missingBranch: false });
    book.deployments[1]!.markets = [lenderClaim("a", "90000"), lenderClaim("b", "1000")];
    expect(navTier(branches, "single-source-or-laggy", book,
      [...paths, ...paths.map((path) => ({ ...path, id: `base:${path.id}`, chain: "base" }))]).tier)
      .toBe("single-source-or-laggy");
  });

  it("retains unknown reviewed weights as material and diagnoses newly funded unreviewed markets without a new tier", () => {
    const branches = morphoBranches();
    const book = lenderBook([lenderClaim("a", "90000")]);
    expect(navTier(branches, "standard-external", book).tier)
      .toBe("single-source-or-laggy");
    book.deployments[0]!.markets.push(lenderClaim("c", "1000"));
    expect(navTier([branches[0]!], "standard-external", book, borrowerPaths(branches)))
      .toEqual({ tier: "standard-external", missingBranch: true });
  });

  it("never drops a material unknown branch or ambiguous same-market core identity", () => {
    const branches = morphoBranches();
    branches[1]!.tier = "opaque-or-unknown";
    const book = lenderBook([lenderClaim("a", "90000"), lenderClaim("b", "1000")]);
    expect(navTier(branches, "standard-external", book).tier)
      .toBe("opaque-or-unknown");
    book.deployments[0]!.markets.push({ ...lenderClaim("b", "1"), morpho: morphoOracle });
    expect(navTier(branches, "opaque-or-unknown", book))
      .toEqual({ tier: "opaque-or-unknown", missingBranch: true });
  });

  it("retains Prime's material OETH internal pricing at 8.06% NAV despite LsETH and weETH dust", () => {
    const branches = morphoBranches();
    branches[1]!.tier = "privileged-internal-pricing";
    branches.push(branch(`market-${marketWord("c").slice(2)}`, "single-source-or-laggy"));
    expect(navTier(branches, "privileged-internal-pricing",
      lenderBook([lenderClaim("a", "90000"), lenderClaim("b", "8060"), lenderClaim("c", "981")]))).toEqual({ tier: "privileged-internal-pricing", missingBranch: false });
    expect(quality("privileged-internal-pricing")).toBe(45);
  });

  it("does not round a uint256-scale claim just below the 1% integer boundary up to material", () => {
    const branches = morphoBranches();
    const nav = 10n ** 60n;
    for (const difference of [-1n, 0n, 1n]) {
      const claim = nav / 100n + difference;
      expect(navTier(branches, "single-source-or-laggy",
        lenderBook([lenderClaim("a", (nav / 2n).toString()), lenderClaim("b", claim.toString())], nav.toString())).tier).toBe(difference < 0n ? "standard-external" : "single-source-or-laggy");
    }
  });

  it("keeps a reviewed path with an unjoined oracle identity material even when a sibling path joins dust", () => {
    const branches = morphoBranches();
    const paths = borrowerPaths(branches);
    paths.push({ ...paths[1]!, id: "unjoined", address: morphoCore });
    expect(navTier(branches, "standard-external",
      lenderBook([lenderClaim("a", "90000"), lenderClaim("b", "1")]), paths))
      .toEqual({ tier: "single-source-or-laggy", missingBranch: false });
  });

  it("can only improve or retain the pre-v10.19 worst reviewed quality across all tier pairs", () => {
    const tiers = [...Object.keys(policy.control.oracleTierQuality), "opaque-or-unknown"] as OracleRiskTier[];
    for (const first of tiers) {
      for (const second of tiers) {
        const branches = morphoBranches();
        branches[0]!.tier = first;
        branches[1]!.tier = second;
        const baseline = quality(first) <= quality(second) ? first : second;
        for (const amount of ["0", "999", "1000", "1001"]) {
          const book = lenderBook([lenderClaim("a", "50000"), lenderClaim("b", amount)]);
          const result = navTier(branches, baseline, book);
          expect(quality(result.tier), `${first}/${second} at ${amount}`).toBeGreaterThanOrEqual(quality(baseline));
          book.deployments[0]!.markets.push(lenderClaim("c", "1"));
          expect(navTier(branches, baseline, book))
            .toEqual({ tier: baseline, missingBranch: true });
        }
      }
    }
  });

  it("does not infer oracleless or improve the aggregate tier for all-idle books", () => {
    const branches = morphoBranches();
    expect(navTier(branches, "single-source-or-laggy",
      lenderBook([]))).toEqual({ tier: "single-source-or-laggy", missingBranch: false });
  });

  it("emits canonical feed:<chain>:<address> oracle failure domains only for current applicable branches", () => {
    const profile = lendingProfile();
    profile.branches![0]!.feeds = [
      { provider: "Chainlink", path: "BTC/USD", chain: "ethereum", address: "0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c" },
    ];
    const current = evaluate(profile);
    expect(current.oracle.failureDomains).toEqual([
      { kind: "oracle-feed", key: "feed:ethereum:0xf4030086522a5beea4988f8ca5b36dbc97bee88c" },
    ]);
    expect(current.control.components.find((c) => c.kind === "oracle")?.failureDomains).toContainEqual({
      kind: "oracle-feed", key: "feed:ethereum:0xf4030086522a5beea4988f8ca5b36dbc97bee88c",
    });
    const stale = evaluate(profile, policy.evidence.evidenceExpiry.reviewedResearchMaxAgeSec + 1);
    expect(stale.oracle.status.observationState).toBe("stale");
    expect(stale.oracle.failureDomains).toBeUndefined();
  });
});
