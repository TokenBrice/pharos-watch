import { describe, expect, it } from "vitest";
import { SAFETY_SCORE_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/safety-score";
import candidatePolicyAsset from "@shared/data/safety-score-v9/methodology-policy-candidate-v1.json";
import {
  CompiledV9AssetInputSchema,
  V9_REASON_CODES,
  V9UnresolvedFactSchema,
  type V9DocumentationPolicy,
  type V9MethodologyPolicy,
} from "@shared/types/safety-score-v9";
import {
  V9_CANDIDATE_POLICY_V1,
  assertV9ReasonCodesRegistered,
  assertV9UnresolvedFactsMatchPolicy,
  assertV9ValidatedPolicyEnvelope,
  lapsedBridgeReviewFloor,
  loadV9MethodologyPolicy,
  resolveV9ReasonTreatment,
  unknownQuality,
} from "../safety-score-v9/policy";
import type { V9EvidenceCause } from "../../types/safety-score-v9-causes";

const P = V9_CANDIDATE_POLICY_V1;
const DIGEST = P.semanticDigest;
const load = loadV9MethodologyPolicy;
const clone = (): V9MethodologyPolicy => structuredClone(P.policy);

function expectRejects(mutate: (p: V9MethodologyPolicy) => unknown, err?: RegExp) {
  const p = clone();
  const res = mutate(p);
  const run = () => load(res === undefined ? p : res);
  if (err) expect(run).toThrow(err);
  else expect(run).toThrow();
}

function expectDigestDiff(mutate: (p: V9MethodologyPolicy) => void) {
  const p = clone();
  mutate(p);
  expect(load(p).semanticDigest).not.toBe(DIGEST);
}

function expectDigestSame(mutate: (p: V9MethodologyPolicy) => void) {
  const p = clone();
  mutate(p);
  expect(load(p).semanticDigest).toBe(DIGEST);
}

describe("Safety Score v9 methodology policy", () => {
  it("retains immutable validated policy identity", () => {
    expect(Object.isFrozen(P.policy.semantic.formula)).toBe(true);
    expect(Object.isFrozen(P.policy.semantic.evidence.evidenceExpiry)).toBe(true);
    expect(load(candidatePolicyAsset).semanticDigest).toBe(DIGEST);
  });

  it.each(["transfer", "freezeExposure", "primaryExit", "governance"] as const)(
    "requires every canonical %s access value once without changing valid policy identity",
    (field) => {
      expectRejects((p) => { const v = p.semantic.accessPostureVocabulary[field]; v[0] = v[v.length - 1]!; });
      expectRejects((p) => { p.semantic.accessPostureVocabulary[field].pop(); });
      expectDigestSame((p) => { p.semantic.accessPostureVocabulary[field].reverse(); });
    },
  );

  it("requires and semantically binds the fractional native-inventory dust limit", () => {
    expect(P.policy.semantic.materiality.nativeInventoryUnmatchedDustShareMax).toBe(1e-5);
    const changed = clone();
    changed.semantic.materiality.nativeInventoryUnmatchedDustShareMax = 2e-5;
    const loaded = load(changed);
    expect(loaded.policy.semantic.materiality.nativeInventoryUnmatchedDustShareMax).toBe(2e-5);
    expect(loaded.semanticDigest).not.toBe(DIGEST);
    for (const invalid of [-1e-5, 1.00001, Number.NaN, Number.POSITIVE_INFINITY, undefined]) {
      expectRejects((p) => ({
        ...p,
        semantic: { ...p.semantic, materiality: { ...p.semantic.materiality, nativeInventoryUnmatchedDustShareMax: invalid } },
      }));
    }
  });

  it("enforces unbounded delivery below bounded physical and bounded physical at most fiat par", () => {
    expectRejects((p) => { p.semantic.exit.unboundedDeliveryCap = p.semantic.exit.outputAssetScores["physical-commodity-delivery"]; });
    expectRejects((p) => { p.semantic.exit.outputAssetScores["physical-commodity-delivery"] = p.semantic.exit.outputAssetScores["stable-single"] + 1; });
    const valid = clone();
    valid.semantic.exit.unboundedDeliveryCap = 54;
    expect(load(valid).policy.semantic.exit.unboundedDeliveryCap).toBe(54);
  });

  it("validates and digests the curated residual admission threshold", () => {
    expectDigestDiff((p) => { p.semantic.backing.reserve.maxUnclassifiedCuratedResidualPct /= 2; });
    for (const v of [-0.001, 100.001, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectRejects((p) => { p.semantic.backing.reserve.maxUnclassifiedCuratedResidualPct = v; });
    }
  });

  it("validates and digests the published residual de-minimis share independently", () => {
    const changed = clone();
    changed.semantic.backing.reserve.publishedResidualDeMinimisMaxShare = 0.1;
    expect(load(changed).semanticDigest).not.toBe(DIGEST);
    expect(changed.semantic.backing.structural.materialExposureShare).toBe(P.policy.semantic.backing.structural.materialExposureShare);
    for (const v of [-0.001, 1.001, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectRejects((p) => { p.semantic.backing.reserve.publishedResidualDeMinimisMaxShare = v; });
    }
  });

  it("validates and digests the halted-chain stall budget", () => {
    expectDigestDiff((p) => { p.semantic.materiality.haltedChainMinStallSec += 1; });
    for (const v of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectRejects((p) => { p.semantic.materiality.haltedChainMinStallSec = v; });
    }
  });

  it("walks every registered reason/cause with no hidden removed ceiling or missing-data NR", () => {
    for (const reason of P.policy.reasonRegistry) {
      for (const cause of ["A", "B", "C", "U"] satisfies V9EvidenceCause[]) {
        const treatment = resolveV9ReasonTreatment(P, reason.code, cause);
        expect(treatment.critical, `${reason.code}:${cause}`).toBe(false);
        expect(treatment.treatment, `${reason.code}:${cause}`).not.toBe("NR");
        if (cause === "A" || cause === "B") {
          expect(treatment.treatment).toBe("diagnostic");
          expect(treatment.scoringDisposition).toBe(cause === "A" ? "excluded-pipeline" : "excluded-uncurated");
        }
      }
    }
  });

  it("validates each moved score-bearing gate in its owning semantic domain", () => {
    expectRejects((p) => { p.semantic.evidence.evidenceExpiry.reviewedResearchMaxAgeSec = 0; });
    expectRejects((p) => { p.semantic.control.materialBridgeHighShareThreshold = 1.01; });
  });

  it.each([
    { minUnavoidableDelaySec: 0, admissibleVotingPower: ["lock-escrowed"] },
    { minUnavoidableDelaySec: 172800.5, admissibleVotingPower: ["lock-escrowed"] },
    { minUnavoidableDelaySec: 172800, admissibleVotingPower: ["live-balance"] },
    { minUnavoidableDelaySec: 172800, admissibleVotingPower: [] },
    { minUnavoidableDelaySec: 172800, admissibleVotingPower: ["lock-escrowed"], bypass: true },
  ])("rejects inadmissible governed issuance policy %j", (change) => {
    expectRejects((p) => { Object.assign(p.semantic.control.governedIssuance, change); });
  });

  it.each([
    { minVetoWindowSec: 0 }, { minVetoWindowSec: -1 }, { minVetoWindowSec: 1209600.5 },
    { maxVetoQuorumBps: 0 }, { maxVetoQuorumBps: 10001 }, { maxVetoQuorumBps: 200.5 },
    { admissibleVotingPower: [] }, { admissibleVotingPower: ["live-balance"] }, { admissibleVotingPower: ["unknown"] },
    { admissibleOverride: [] }, { admissibleOverride: ["unknown"] }, { admissibleOverride: ["majority"] },
    { restructureMinEquityMultiple: 0 }, { restructureMinEquityMultiple: -1 }, { restructureMinEquityMultiple: 1.5 },
    { bypass: true },
  ])("rejects inadmissible minority veto policy %j", (change) => {
    expectRejects((p) => { Object.assign(p.semantic.control.governedIssuance.minorityVeto, change); });
  });

  it.each([
    { minRateChangeDelaySec: -1 }, { minRateChangeDelaySec: 172800.5 },
    { admissibleRateChangeRules: [] }, { admissibleRateChangeRules: ["unrestricted"] },
    { admissibleRateChangeRules: ["unknown"] }, { bypass: true },
  ])("rejects inadmissible monetary-policy gates %j", (change) => {
    expectRejects((p) => { Object.assign(p.semantic.control.governedIssuance.minorityVeto.monetaryPolicy, change); });
  });

  const semanticMutations: [string, (p: V9MethodologyPolicy) => void][] = [
    ["unknown Backing research", (p) => { p.semantic.unknownQuality.backing.U = 51; }],
    ["holder loss recovery", (p) => { p.semantic.formula.realizedHolderLoss.recoveryDays += 1; }],
    ["bridge materiality", (p) => { p.semantic.control.materialBridgeHighShareThreshold = 0.24; }],
    ["authority economic bound", (p) => { p.semantic.control.authorityLadder.economicBoundCredit = 11; }],
    ["governed issuance delay", (p) => { p.semantic.control.governedIssuance.minUnavoidableDelaySec += 1; }],
    ["governed issuance voting power", (p) => { p.semantic.control.governedIssuance.admissibleVotingPower = ["lock-escrowed"]; }],
    ["authority quorum", (p) => { p.semantic.control.authorityLadder.quorum = 66; }],
    ["veto window", (p) => { p.semantic.control.governedIssuance.minorityVeto.minVetoWindowSec += 1; }],
    ["veto quorum", (p) => { p.semantic.control.governedIssuance.minorityVeto.maxVetoQuorumBps += 1; }],
    ["veto voting power", (p) => { p.semantic.control.governedIssuance.minorityVeto.admissibleVotingPower = ["holding-period-weighted"]; }],
    ["veto override", (p) => { p.semantic.control.governedIssuance.minorityVeto.admissibleOverride = ["none"]; }],
    ["monetary-policy delay", (p) => { p.semantic.control.governedIssuance.minorityVeto.monetaryPolicy.minRateChangeDelaySec += 1; }],
    ["restructure equity margin", (p) => { p.semantic.control.governedIssuance.minorityVeto.restructureMinEquityMultiple += 1; }],
    ["bounded liquid age", (p) => { p.semantic.backing.reserve.boundedFacts.currentLiquidFractionMaxAgeSec += 1; }],
    ["bounded observed maturity quality", (p) => { p.semantic.backing.reserve.boundedFacts.observedMaturityQualityLevel = "weak"; }],
    ["bounded current availability quality", (p) => { p.semantic.backing.reserve.boundedFacts.currentAvailabilityQualityLevel = "adequate"; p.semantic.backing.reserve.liquidityQuality["seven-days"] = 90; }],
  ];
  const evidenceExpiry = P.policy.semantic.evidence.evidenceExpiry;
  for (const field of Object.keys(evidenceExpiry) as (keyof typeof evidenceExpiry)[]) {
    semanticMutations.push([`evidence expiry: ${field}`, (p) => { p.semantic.evidence.evidenceExpiry[field] += 1; }]);
  }
  it.each(semanticMutations)("changes the semantic digest for %s", (_name, change) => {
    expectDigestDiff(change);
  });

  it("canonicalizes bounded-fact vocabulary order but rejects informational stress protection", () => {
    expectDigestSame((p) => {
      const bf = p.semantic.backing.reserve.boundedFacts;
      bf.factKinds.reverse();
      bf.scopeKinds.reverse();
      bf.termUnits.reverse();
    });
    expectRejects((p) => { p.semantic.backing.reserve.boundedFacts.currentAvailabilityQualityLevel = "strong"; });
  });

  it("keeps cause-keyed Backing and Control pricing but makes unknown Exit cause-neutral", () => {
    expect(P.policy.semantic.unknownQuality).toEqual({ backing: { C: 35, U: 50 }, exit: { C: 50, U: 50 }, control: { C: 50, U: 60 } });
    for (const pillar of ["backing", "exit", "control"] as const) {
      expectRejects((p) => { p.semantic.unknownQuality[pillar].U = Number.NaN; });
    }
    expect(lapsedBridgeReviewFloor()).toBe(45);
    expectRejects((p) => { p.semantic.control.bridgeTierQuality["external-lock-mint"] = 55; }, /monotonicity/);
  });

  it.each(["backing", "exit", "control"] as const)(
    "prices an unknown %s factor consistently even when its status includes an adverse gap",
    (pillar) => {
      const quality = P.policy.semantic.unknownQuality[pillar];
      expect(unknownQuality(pillar, "C")).toBe(quality.C);
      for (const cause of ["A", "B", "U", "D", null, undefined] as const) {
        expect(unknownQuality(pillar, cause)).toBe(quality.U);
      }
    },
  );

  it("admits a missing pillar without inventing critical unresolved evidence", () => {
    const unresolved = [{
      code: "missing-pillar-evidence" as const, reason: "No usable pillar evidence.",
      cause: "U" as const, critical: false, responsibility: "unresearched" as const,
    }];
    const schema = CompiledV9AssetInputSchema.shape.pillars.shape.backing;
    for (const facts of [[], unresolved]) {
      expect(schema.parse({ score: null, evidenceLevel: "insufficient", evidence: [], unresolved: facts }).score).toBeNull();
      expect(() => assertV9UnresolvedFactsMatchPolicy(P, facts)).not.toThrow();
    }
    expect(() => schema.parse({ score: 80, evidenceLevel: "strong", evidence: [], unresolved: [] })).toThrow(/at least one evidence reference/);
  });

  it("requires the active measured-compromise rung independently of unknown controller quality", () => {
    expectRejects((p) => { delete (p.semantic.control.authorityLadder as Partial<typeof p.semantic.control.authorityLadder>).compromised; });
    expect(P.policy.semantic.control.authorityLadder.compromised).toBeLessThan(P.policy.semantic.unknownQuality.control.C);
  });

  it("makes object order and set-like array order digest-neutral", () => {
    expectDigestSame((p) => {
      p.reasonRegistry.reverse();
      for (const entry of p.reasonRegistry) {
        entry.archetypes.reverse();
        entry.pathKinds.reverse();
        entry.permittedTreatments.reverse();
      }
      p.semantic.exit.scoreableEvidenceKinds.dex.reverse();
      p.semantic.accessPostureVocabulary.governance.reverse();
      p.semantic.backing.reserve.maturityNotApplicableClasses.reverse();
      p.semantic.backing.archetypes.cdp.serialComponentKeys.reverse();
      p.semantic.control.governedIssuance.admissibleVotingPower.reverse();
      p.semantic.control.governedIssuance.minorityVeto.admissibleVotingPower.reverse();
      p.semantic.control.governedIssuance.minorityVeto.admissibleOverride.reverse();
    });
    expect(load({
      reasonRegistry: candidatePolicyAsset.reasonRegistry,
      semantic: candidatePolicyAsset.semantic,
      releaseVersion: candidatePolicyAsset.releaseVersion,
      lifecycle: candidatePolicyAsset.lifecycle,
      policyId: candidatePolicyAsset.policyId,
      schemaVersion: candidatePolicyAsset.schemaVersion,
    }).semanticDigest).toBe(DIGEST);
  });

  it("accepts a reversed reviewed mature-chain set without changing the digest", () => {
    const reordered = clone();
    reordered.semantic.materiality.matureChains.reverse();
    expect(reordered.semantic.materiality.matureChains).not.toEqual(P.policy.semantic.materiality.matureChains);
    expect(load(reordered).semanticDigest).toBe(DIGEST);
  });

  it("rejects an authored mature-chain set missing a reviewed slug", () => {
    expectRejects((p) => { p.semantic.materiality.matureChains.pop(); }, /must derive from chain-maturity-reviews/);
  });

  it("rejects non-string mature-chain members before canonicalizing the set", () => {
    expectRejects((p) => ({
      ...p, semantic: { ...p.semantic, materiality: { ...p.semantic.materiality, matureChains: [42] } },
    }), /must be an array of reviewed chain slugs/);
  });

  it("excludes valid policy identities and release versions but includes semantic decisions", () => {
    expectDigestSame((p) => { p.policyId = "safety-score-v9-audit"; expect(p.policyId).not.toBe(P.policy.policyId); });
    expectDigestSame((p) => { p.releaseVersion = "99.0"; expect(p.releaseVersion).not.toBe(P.policy.releaseVersion); });
    expectDigestDiff((p) => { p.semantic.formula.pillarWeights.backing = 0.39; p.semantic.formula.pillarWeights.exit = 0.36; });
    expectDigestDiff((p) => { p.semantic.formula.capTiePriority.reverse(); });
    expectDigestDiff((p) => {
      p.semantic.backing.archetypes["fiat-cash"].componentWeights["claim-and-segregation"] = 0.17;
      p.semantic.backing.archetypes["fiat-cash"].componentWeights["custody-continuity"] = 0.13;
    });
  });

  it("includes the parent-mechanism bypass decision in the semantic digest and rejects unbalanced native-family weights", () => {
    expectDigestDiff((p) => { p.semantic.backing.archetypes["shared-reserve"].allowCompleteLiveParentMechanismBypass = true; });
    expectRejects((p) => { p.semantic.backing.archetypes["shared-reserve"].componentWeights["liability-conservation"] = 0; });
    expectRejects((p) => {
      delete (p.semantic.backing.archetypes["ucits-trs-fund"] as Partial<typeof p.semantic.backing.archetypes["ucits-trs-fund"]>).allowCompleteLiveParentMechanismBypass;
    });
  });

  it("rejects malformed weights, bands, grades, and policy bypass fields", () => {
    expectRejects((p) => { p.semantic.formula.pillarWeights.backing = 0.5; }, /weights must sum to 1/i);
    expectRejects((p) => { (p.semantic.formula.trackRecordCeilings[0] as { minMonthsInclusive: number }).minMonthsInclusive = 1; });
    expectRejects((p) => {
      (p.semantic.formula.trackRecordCeilings as unknown[]).push({
        minMonthsInclusive: 24, maxMonthsExclusive: 36, limit: 86, kind: "track-record:<36m", reason: "Removed age tier.",
      });
    });
    expectRejects((p) => { p.semantic.formula.gradeThresholds.reverse(); }, /every rated grade/i);
    expectRejects((p) => {
      const m = p.semantic.materiality as unknown as Record<string, unknown>;
      m.matureChainShareThreshold = m.commonModeShareThreshold;
      delete m.commonModeShareThreshold;
    });
    expectRejects((p) => { p.semantic.materiality.commonModeHighShareThreshold = p.semantic.materiality.commonModeShareThreshold; }, /must exceed/i);
    expectRejects((p) => ({ ...p, assetIds: ["usdc"] }));
  });

  it("requires exact signal, disposition, priority, and reason coverage", () => {
    expectRejects((p) => { p.semantic.evidence.dispositions.pop(); }, /every fact class/i);
    expectRejects((p) => { p.semantic.formula.capTiePriority[0] = p.semantic.formula.capTiePriority[1]!; }, /every cap source/i);
    expectRejects((p) => { p.reasonRegistry.pop(); }, /every V9 reason code/i);
    expectRejects((p) => { p.reasonRegistry.find((e) => e.code === "missing-pillar")!.defaultTreatment = "pillar"; }, /permitted treatments/i);
    expectRejects((p) => ({
      ...p,
      reasonRegistry: p.reasonRegistry.map((e) => e.code === "material-unknown-reserve-exposure"
        ? { ...e, ceilingRule: { source: "evidence-level", level: "strong" } } : e),
    }));
  });

  it("closes the candidate registry over current reason and structural kinds", () => {
    expect(new Set(P.policy.reasonRegistry.map((e) => e.code))).toEqual(new Set(V9_REASON_CODES));
    expect(() => assertV9ReasonCodesRegistered(P, V9_REASON_CODES)).not.toThrow();
    expect(() => assertV9ReasonCodesRegistered(P, ["future-unregistered-reason"])).toThrow(/future-unregistered-reason/);
  });

  it("checks unresolved criticality against its cause rather than historical ownership labels", () => {
    const raw = {
      code: "material-reserve-slice-unstructured" as const, reason: "Missing reviewed fields.",
      cause: "U" as const, critical: true, responsibility: "issuer-undisclosed" as const,
    };
    expect(resolveV9ReasonTreatment(P, raw.code, "U")).toMatchObject({ critical: false, treatment: "pillar" });
    expect(() => assertV9UnresolvedFactsMatchPolicy(P, [raw])).toThrow();
    expect(() => assertV9UnresolvedFactsMatchPolicy(P, [{ ...raw, critical: false }])).not.toThrow();
    expect(() => V9UnresolvedFactSchema.parse({ ...raw, code: "future-unregistered-reason" })).toThrow();
  });

  it("does not accept a caller-supplied digest as a validated policy", () => {
    const forged = { policy: clone(), semanticDigest: DIGEST };
    expect(() => assertV9ValidatedPolicyEnvelope(forged)).toThrow(/loadV9MethodologyPolicy/);
    expect(() => assertV9ReasonCodesRegistered(forged, [])).toThrow(/loadV9MethodologyPolicy/);
    expect(() => assertV9UnresolvedFactsMatchPolicy(forged, [])).toThrow(/loadV9MethodologyPolicy/);
  });

  it("keeps exactly the five whole-score ceiling families", () => {
    expect(new Set(P.policy.semantic.formula.capTiePriority)).toEqual(
      new Set(["active-depeg", "parent", "track-record", "realized-holder-loss", "speculative-credit"]),
    );
  });

  it("enforces strict 8-key wrapperStrategyCap monotonicity", () => {
    expect(P.policy.semantic.formula.wrapperStrategyCap).toEqual({
      pure: 2, seniorTranche: 3, staked: 3, immutableVault: 3, vault: 5, bondMaturity: 5, riskAbsorption: 10, concentratedCollateral: 3,
    });
    for (const patch of [
      { pure: 4 }, { staked: 6 }, { vault: 11 }, { seniorTranche: 6 }, { immutableVault: 6 },
      { bondMaturity: 6 }, { concentratedCollateral: 1 }, { concentratedCollateral: 11 }, { staked: 10, vault: 10 },
    ]) expectRejects((p) => { Object.assign(p.semantic.formula.wrapperStrategyCap, patch); }, /monotonic/i);
  });
});

describe("v10.05 operational governance policy", () => {
  it.each([
    "maxAnnualOperationalRatePpm", "maxKeeperProportionalRewardPpm",
    "maxKeeperFixedRewardSupplyPpm", "minKeeperRepeatSec",
  ] as const)("digests every mutable H screen %s", (field) => {
    expectDigestDiff((p) => { p.semantic.control.governedIssuance.operationalFlow[field]++; });
    expectRejects((p) => {
      delete (p.semantic.control.governedIssuance.operationalFlow as Partial<typeof p.semantic.control.governedIssuance.operationalFlow>)[field];
    });
  });

  it("pins operational evidence units without duplicate policy keys", () => {
    expect(P.policy.releaseVersion).toBe(SAFETY_SCORE_METHODOLOGY_VERSION);
    for (const field of ["annualWindowSec", "keeperWindowSec", "requiresLifetimeBudget"] as const) {
      expectRejects((p) => {
        const flow = p.semantic.control.governedIssuance.operationalFlow;
        Object.assign(flow, { [field]: field === "requiresLifetimeBudget" ? true : flow[field] + 1 });
      });
    }
    expectRejects((p) => {
      Object.assign(p.semantic.control.governedIssuance.operationalFlow, { maxAggregateKeeperRepeatRewardSupplyPpmPer86400Sec: 1000 });
    });
  });

  it("accepts the annual-window exposure anchor equality and rejects one second above it", () => {
    const changed = clone();
    const governed = changed.semantic.control.governedIssuance;
    governed.minUnavoidableDelaySec = governed.operationalFlow.annualWindowSec;
    expect(load(changed).policy.semantic.control.governedIssuance.minUnavoidableDelaySec).toBe(governed.operationalFlow.annualWindowSec);
    governed.minUnavoidableDelaySec++;
    expect(() => load(changed)).toThrow();
  });

  it("canonicalizes doctrine lists but rejects any weakening or duplicate", () => {
    expectDigestSame((p) => {
      const d = p.semantic.control.governedIssuance.votingControl;
      d.affiliatedKinds.reverse();
      d.admissiblePrivilegedVoteCreation.reverse();
      d.admissibleForcedDelegation.reverse();
    });
    for (const field of Object.keys(P.policy.semantic.control.governedIssuance.votingControl)) {
      expectRejects((p) => { delete (p.semantic.control.governedIssuance.votingControl as Record<string, unknown>)[field]; });
    }
    for (const change of [
      { affiliatedKinds: ["issuer", "council"] }, { affiliatedKinds: ["issuer", "council", "team", "team"] },
      { admissiblePrivilegedVoteCreation: ["none", "independent"] }, { admissibleForcedDelegation: ["none"] },
      { maxAffiliatedUnilateralRouteCount: 1 }, { unknownBeneficialAffiliation: "deny" },
      { ownLockedVotesAboveThreshold: "deny" }, { otherHolderKeyVotesAboveThreshold: "admit" },
    ]) {
      expectRejects((p) => { Object.assign(p.semantic.control.governedIssuance.votingControl, change); });
    }
  });
});

const DOC_REASONS: readonly [V9DocumentationPolicy["reasonOrder"][number], string, V9DocumentationPolicy["reasons"][number]["threshold"]][] = [
  ["no-scoring-path", "Custody question outside the scoring path", null],
  ["unknown-scores-as-no-credit", "Mint control credit already withheld", null],
  ["unscored-diagnostic", "Diagnostic datum, not scored", null],
  ["coverage-label", "DEX coverage label only", null],
  ["immaterial-deployment", "Deployment share below the immaterial bar", { sharePctKey: "documentationImmaterialSharePct" }],
  ["reserve-dust", "Reserve exposure below the dust bar", { sharePctKey: "reserveDustBookSharePct" }],
];

function documentationFixture(): V9DocumentationPolicy {
  return {
    reasonOrder: DOC_REASONS.map(([reason]) => reason),
    reasons: DOC_REASONS.map(([reason, publicLabel, threshold]) => ({ reason, publicLabel, threshold: threshold ? { ...threshold } : null })),
    documentationImmaterialSharePct: 1,
    maxAttributableScorePoints: 0.1,
    reserveDustBookSharePct: 0.01,
    reserveDustResidualMaxBookSharePct: 0.1,
    retainExpiredScopedQuestions: true,
  };
}

function policyWithDocumentation(documentation: unknown): unknown {
  const policy = structuredClone(candidatePolicyAsset) as unknown as Record<string, unknown>;
  const semantic = policy.semantic as Record<string, unknown>;
  return { ...policy, semantic: { ...semantic, evidence: { ...(semantic.evidence as Record<string, unknown>), documentation } } };
}

function expectDocRejects(mutate: (doc: V9DocumentationPolicy) => unknown, err?: RegExp) {
  const doc = documentationFixture();
  const res = mutate(doc);
  const run = () => load(policyWithDocumentation(res === undefined ? doc : res));
  if (err) expect(run).toThrow(err);
  else expect(run).toThrow();
}

describe("documentation-class policy", () => {
  it("authors the block and binds it into the digest, while earlier policies may omit it", () => {
    expect(P.policy.semantic.evidence.documentation).toEqual(documentationFixture());
    const loaded = load(policyWithDocumentation(documentationFixture()));
    expect(loaded.policy.semantic.evidence.documentation).toEqual(documentationFixture());
    expect(loaded.semanticDigest).toBe(DIGEST);

    const withoutBlock = structuredClone(candidatePolicyAsset) as { semantic: { evidence: Record<string, unknown> } };
    Reflect.deleteProperty(withoutBlock.semantic.evidence, "documentation");
    const counting = load(withoutBlock);
    expect(counting.policy.semantic.evidence.documentation).toBeUndefined();
    expect(counting.semanticDigest).not.toBe(DIGEST);
  });

  it.each([
    ["precedence", (d: V9DocumentationPolicy) => { d.reasonOrder.reverse(); d.reasons.reverse(); }],
    ["public label", (d: V9DocumentationPolicy) => { d.reasons[0]!.publicLabel = "Renamed"; }],
    ["retention switch", (d: V9DocumentationPolicy) => { d.retainExpiredScopedQuestions = false; }],
    ["immaterial share bar", (d: V9DocumentationPolicy) => { d.documentationImmaterialSharePct = 0.5; }],
    ["attributable points", (d: V9DocumentationPolicy) => { d.maxAttributableScorePoints = 0.2; }],
    ["reserve dust share", (d: V9DocumentationPolicy) => { d.reserveDustBookSharePct = 0.005; }],
    ["residual bar", (d: V9DocumentationPolicy) => { d.reserveDustResidualMaxBookSharePct = 0.2; }],
  ] as [string, (d: V9DocumentationPolicy) => void][])("changes the semantic digest when the %s changes", (_name, change) => {
    const d = documentationFixture();
    change(d);
    const loaded = load(policyWithDocumentation(d));
    expect(loaded.semanticDigest).not.toBe(DIGEST);
    expect(load(policyWithDocumentation(documentationFixture())).semanticDigest).not.toBe(loaded.semanticDigest);
  });

  it("requires the exact reason vocabulary in precedence order", () => {
    expectDocRejects((d) => { d.reasons.pop(); }, /cover the vocabulary/);
    expectDocRejects((d) => { d.reasons[5] = { ...d.reasons[4]! }; }, /cover the vocabulary/);
    expectDocRejects((d) => { d.reasonOrder[5] = d.reasonOrder[0]!; }, /precedence must list every reason/);
    expectDocRejects((d) => { [d.reasonOrder[0], d.reasonOrder[1]] = [d.reasonOrder[1]!, d.reasonOrder[0]!]; }, /listed in reasonOrder/);
  });

  it("fails closed on removed keys, threshold and bar incoherence", () => {
    expectDocRejects((d) => ({ ...d, reasons: d.reasons.map((e) => ({ ...e, retention: "stale-documentation" })) }));
    expectDocRejects((d) => ({
      ...d,
      reasons: d.reasons.map((e, i) => i === 4 ? { ...e, threshold: { kind: "known-share-pct", sharePctKey: "documentationImmaterialSharePct" } } : e),
    }));
    expectDocRejects((d) => { d.reasons[4]!.threshold = null; }, /requires the documentationImmaterialSharePct threshold/);
    expectDocRejects((d) => { d.reasons[0]!.threshold = { sharePctKey: "documentationImmaterialSharePct" }; }, /bounded by its predicate/);
    expectDocRejects((d) => { d.reasons[4]!.threshold = { sharePctKey: "reserveDustBookSharePct" }; }, /requires the documentationImmaterialSharePct threshold/);
    expectDocRejects((d) => { d.reserveDustBookSharePct = d.reserveDustResidualMaxBookSharePct; }, /residual bar must exceed the per-row dust share/);
    expectDocRejects((d) => { d.documentationImmaterialSharePct = P.policy.semantic.materiality.deploymentMaterialSharePct; }, /strictly below the deployment materiality threshold/);
  });

  it("accepts values one step inside every configured bar", () => {
    const inside = documentationFixture();
    inside.documentationImmaterialSharePct = P.policy.semantic.materiality.deploymentMaterialSharePct - 0.01;
    inside.reserveDustBookSharePct = 0.0999;
    inside.maxAttributableScorePoints = 1;
    expect(load(policyWithDocumentation(inside)).policy.semantic.evidence.documentation?.reserveDustBookSharePct).toBe(0.0999);
  });

  it.each([
    "documentationImmaterialSharePct",
    "maxAttributableScorePoints",
    "reserveDustBookSharePct",
    "reserveDustResidualMaxBookSharePct",
  ] as const)("rejects non-positive or non-finite %s", (field) => {
    for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectDocRejects((d) => { (d as unknown as Record<string, unknown>)[field] = invalid; });
    }
  });

  it("rejects a declared point bound above one point and open or extended blocks", () => {
    expectDocRejects((d) => { d.maxAttributableScorePoints = 1.01; });
    expectDocRejects((d) => { delete (d as Partial<V9DocumentationPolicy>).retainExpiredScopedQuestions; });
    expectDocRejects((d) => ({ ...d, scoringThreshold: 1 }));
  });
});

describe("v10.38 producer admission keys", () => {
  it("authors the A2 margin, B3 source ceilings, census gates and U4 certificate window", () => {
    const s = P.policy.semantic;
    expect(s.exit.executionModels["erc4626-instant"]).toMatchObject({ evaluationLagSec: 7200, priceMaxAgeSec: 18000 });
    expect(s.supplyAttribution.chainSupplyMaxAgeBySource).toEqual({
      defaultMaxAgeSec: 1800,
      carryForwardExtraSec: 3600,
      maxAgeSecBySource: { "report-cards-chain-circulating": 5400, "deployment-supply-census-v1": 5400 },
    });
    expect(s.supplyAttribution.deploymentSupplyCensus).toMatchObject({
      model: "deployment-supply-census-v1", tier1Read: "total-supply", pinnedHeaderPerChain: true,
      evmMulticallMaxBatchSize: 64, solanaCommitment: "finalized", maxDeploymentsPerAsset: 64,
    });
    expect(s.supplyAttribution.deploymentSupplyCensus).not.toHaveProperty("observationMaxAgeSec");
    expect(s.supplyAttribution.deploymentSupplyCensus).not.toHaveProperty("observationMaxSkewSec");
    expect(s.evidence.laneIncidentCertificateMaxAgeSec).toBe(2_592_000);
  });

  it("keeps the evaluation-lag margin inside the price window and refuses fractions or negatives", () => {
    const inside = clone();
    inside.semantic.exit.executionModels["erc4626-instant"]!.evaluationLagSec = 17_999;
    expect(load(inside).policy.semantic.exit.executionModels["erc4626-instant"]!.evaluationLagSec).toBe(17_999);
    for (const invalid of [18_000, 18_001, -1, 1.5]) {
      expectRejects((p) => { p.semantic.exit.executionModels["erc4626-instant"]!.evaluationLagSec = invalid; });
    }
  });

  it("caps the provider and census sources at the default plus carry window", () => {
    expectRejects((p) => {
      p.semantic.supplyAttribution.chainSupplyMaxAgeBySource.maxAgeSecBySource["report-cards-chain-circulating"] = 5_401;
    }, /cannot exceed the default plus carry window/);
    for (const key of ["report-cards-chain-circulating", "deployment-supply-census-v1"] as const) {
      expectRejects((p) => {
        delete p.semantic.supplyAttribution.chainSupplyMaxAgeBySource.maxAgeSecBySource[key];
      }, /must declare their ceiling/);
    }
    const atCeiling = clone();
    atCeiling.semantic.supplyAttribution.chainSupplyMaxAgeBySource.maxAgeSecBySource["report-cards-chain-circulating"] = 5_400;
    expect(load(atCeiling).policy.semantic.supplyAttribution.chainSupplyMaxAgeBySource.maxAgeSecBySource["report-cards-chain-circulating"]).toBe(5_400);
  });

  it("derives the documented window from the authored default plus carry", () => {
    const widened = clone();
    widened.semantic.supplyAttribution.chainSupplyMaxAgeBySource.defaultMaxAgeSec = 1_900;
    widened.semantic.supplyAttribution.chainSupplyMaxAgeBySource.maxAgeSecBySource["report-cards-chain-circulating"] = 5_401;
    expect(load(widened).policy.semantic.supplyAttribution.chainSupplyMaxAgeBySource.maxAgeSecBySource["report-cards-chain-circulating"]).toBe(5_401);
  });

  it("bounds census batches and the per-asset deployment cap at 64", () => {
    for (const mutate of [
      (c: V9MethodologyPolicy["semantic"]["supplyAttribution"]["deploymentSupplyCensus"]) => { c.evmMulticallMaxBatchSize = 65; },
      (c: V9MethodologyPolicy["semantic"]["supplyAttribution"]["deploymentSupplyCensus"]) => { c.maxDeploymentsPerAsset = 65; },
      (c: V9MethodologyPolicy["semantic"]["supplyAttribution"]["deploymentSupplyCensus"]) => { c.solanaMaxAccountsPerRequest = 101; },
    ]) {
      expectRejects((p) => { mutate(p.semantic.supplyAttribution.deploymentSupplyCensus); });
    }
  });

  it("requires a positive lane certificate window", () => {
    expectRejects((p) => { Reflect.deleteProperty(p.semantic.evidence as unknown as Record<string, unknown>, "laneIncidentCertificateMaxAgeSec"); });
    for (const invalid of [0, -1, 1.5]) {
      expectRejects((p) => { p.semantic.evidence.laneIncidentCertificateMaxAgeSec = invalid; });
    }
  });

  it("binds every v10.38 key into the semantic digest", () => {
    for (const mutate of [
      (p: V9MethodologyPolicy) => { p.semantic.exit.executionModels["erc4626-instant"]!.evaluationLagSec = 7_201; },
      (p: V9MethodologyPolicy) => { p.semantic.supplyAttribution.chainSupplyMaxAgeBySource.defaultMaxAgeSec = 1_801; },
      (p: V9MethodologyPolicy) => { p.semantic.supplyAttribution.deploymentSupplyCensus.maxDeploymentsPerAsset = 63; },
      (p: V9MethodologyPolicy) => { p.semantic.evidence.laneIncidentCertificateMaxAgeSec = 2_592_001; },
    ]) {
      expectDigestDiff(mutate);
    }
  });
});
