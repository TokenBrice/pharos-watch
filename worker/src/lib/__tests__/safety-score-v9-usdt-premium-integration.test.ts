import {
  evaluateV9FactSet,
  evaluateValidatedV9FactSet,
} from "@shared/lib/safety-score-v9/evaluate-set";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import {
  createReportCardsFixedInput,
  type ReportCardsFixedInputDraft,
} from "../../test-helpers/report-cards-fixed-input";
import { buildSafetyScoreV9BaselineExtensionFromNormalizedInput, buildSafetyScoreV9BaselineExtension } from "../safety-score-v9/extension";
import { compileSafetyScoreV9FactSetFromNormalizedInput, compileSafetyScoreV9FactSetFromFixedInput } from "../safety-score-v9/fact-set";
import { capturedAccessMetaById } from "./safety-score-v9-capture.test-support";
import { buildSafetyScoreV9ReplayArtifact } from "../../../scripts/replay-safety-score-v9";
import { buildSafetyScoreV9Candidate } from "../safety-score-v9/candidate";
import { projectSafetyScoreV9PublicationToPublicSnapshot } from "../report-cards-v9-cache";
import { projectKeyedExitBreakdown } from "../report-cards-v9-projection";
import { ReportCardsV9CurrentResponseSchema } from "\@shared/types/report-cards-v9-current";
import { SafetyScoreV9CommonModeGroupsSchema } from "@shared/types/safety-score-v9-public";
import { projectSafetyScoreV9CommonModeGroups } from "@shared/lib/safety-score-v9/public";
import { resolveV9PublicWitnessTexts } from "@shared/types/safety-score-v9-public-witness-texts";
import { evaluateV9ReserveExposures } from "@shared/lib/safety-score-v9/backing";
import type {
  V9BackingAssetInput,
  V9ResolvedUpstreamExposure,
  ReserveEvaluation,
} from "@shared/lib/safety-score-v9/backing-primitives";
import { scoreV9Input } from "@shared/lib/safety-score-v9/formula";
import type { V9FactStatusV2, V9ReserveExposureFactV2 } from "@shared/types/safety-score-v9-facts";
import * as redemptionBackstops from "@shared/lib/redemption-backstops";

type ReplayCapture = { draft: ReportCardsFixedInputDraft; publishedAtSec: number };
const productionCapture = readGzipJsonFixture<ReplayCapture>(
  new URL("./fixtures/safety-score-v9-usdt-premium-capture.json.gz", import.meta.url),
);
const miniCapture = readGzipJsonFixture<ReplayCapture>(
  new URL("./fixtures/safety-score-v9-rateable-mini-capture.json.gz", import.meta.url),
);

const EXPECTED_MARKET_ORDER = [
  "usdt-tether",
  "usdc-circle",
  "dai-makerdao",
  "susdt-spark",
] as const;

const USDT_ID = "usdt-tether";
const PEG_PREMIUM_WEIGHT = V9_CANDIDATE_POLICY_V1.policy.semantic.formula.pegPremiumWeight;

function observedUsdtDraft(): ReportCardsFixedInputDraft {
  const draft = structuredClone(productionCapture.draft);
  // This legacy capture predates the asset quote clock. The premium scenarios
  // give the preserved USDT price a fresh observation to exercise eligibility.
  const row = draft.pegDataById[USDT_ID]!;
  draft.pegDataById[USDT_ID] = {
    ...row,
    priceSource: "coingecko",
    priceObservedAt: draft.clockSec - 60,
    priceObservedAtMode: "upstream",
  };
  return draft;
}

function evaluateCapture(fixedInput: ReturnType<typeof createReportCardsFixedInput>) {
  const extension = buildSafetyScoreV9BaselineExtensionFromNormalizedInput(fixedInput, {
    metaById: capturedAccessMetaById,
    // Freeze optional transfer overlays as well as blacklist evidence.
    reviewedTransferFacts: new Map(),
  });
  const facts = compileSafetyScoreV9FactSetFromNormalizedInput(fixedInput, extension);
  const evaluated = evaluateV9FactSet(facts, V9_CANDIDATE_POLICY_V1);
  return {
    factsById: new Map(facts.assets.map((asset) => [asset.assetId, asset])),
    evaluatedById: new Map(evaluated.assets.map((asset) => [asset.assetId, asset])),
  };
}

/**
 * The production capture with an open USDT event, expressed the v10.42 way: the
 * any-direction peak witnesses `activeDepeg`, and only a discount feeds the caps.
 */
function directionalCapture(openEvent: { discountPeakBps: number | null }) {
  const draft = observedUsdtDraft();
  const usdt = draft.pegDataById[USDT_ID]!;
  const anyDirectionPeakBps = openEvent.discountPeakBps ?? 1_619;
  return createReportCardsFixedInput({
    ...draft,
    pegDataById: {
      ...draft.pegDataById,
      [USDT_ID]: {
        ...usdt,
        activeDepeg: true,
        lastEventAt: draft.clockSec - 3 * 86_400,
        eventCount: Math.max(1, usdt.eventCount),
      },
    },
    activeDepegPeakBpsById: { [USDT_ID]: anyDirectionPeakBps },
    safetyScoreV9DirectionalPeg: {
      premiumWeight: PEG_PREMIUM_WEIGHT,
      pegScoreById: Object.fromEntries(
        Object.entries(draft.pegDataById).map(([assetId, row]) => [assetId, row.pegScore]),
      ),
      // Keyed by the witness id; null records a premium-only open event.
      activeDiscountPeakBpsById: { [USDT_ID]: openEvent.discountPeakBps },
    },
  });
}

// Scoped from the recovered 2026-07-24 exact production capture so the
// integration test retains USDT's measured Curve routes and real wrapper facts.
// Producer epochs retain their relative ages at the 2026-11-02 scoring clock,
// past the registry's 2026-10-30 USDT BDO Q3 attestation pin and the
// 2026-11-01 custody recheck. Access reviews are captured separately so later
// catalog reviews cannot quarantine this historical input.
// susdt-spark live rows are refreshed to the erc4626-single-asset adapter's
// current keyed two-slice emission so the capture tracks the 2026-09-29
// spUSDT re-curation instead of the retired single unkeyed row.
describe("Safety Score v9 USDT premium production integration", () => {
  it("preserves the serial parent after a reserve non-link without inheriting USDT's asset premium", () => {
    const fixedInput = createReportCardsFixedInput(observedUsdtDraft());
    const extension =
      buildSafetyScoreV9BaselineExtensionFromNormalizedInput(fixedInput, {
        metaById: capturedAccessMetaById,
        // Freeze optional transfer overlays as well as blacklist evidence.
        reviewedTransferFacts: new Map(),
      });
    const facts = compileSafetyScoreV9FactSetFromNormalizedInput(
      fixedInput,
      extension,
    );

    const strict = evaluateV9FactSet(facts, V9_CANDIDATE_POLICY_V1);
    const trusted = evaluateValidatedV9FactSet(
      facts,
      V9_CANDIDATE_POLICY_V1,
    );

    expect(trusted).toEqual(strict);

    const factsById = new Map(
      facts.assets.map((asset) => [asset.assetId, asset]),
    );
    const evaluatedById = new Map(
      trusted.assets.map((asset) => [asset.assetId, asset]),
    );
    const supplyOrder = [...facts.assets]
      .sort(
        (left, right) =>
          right.supply.circulatingUsd! - left.supply.circulatingUsd!,
      )
      .map((asset) => asset.assetId);

    expect(supplyOrder).toEqual(EXPECTED_MARKET_ORDER);
    expect(factsById.get("usdt-tether")).not.toHaveProperty("marketRank");
    for (const [index, assetId] of EXPECTED_MARKET_ORDER.entries()) {
      expect(evaluatedById.get(assetId)?.scoreInput.marketRank).toBe(index + 1);
    }

    const usdt = evaluatedById.get("usdt-tether")!;
    // The longevity premium is public-only. Pending TRON maturity research
    // retains uncertainty without an authored-failure deployment charge.
    expect(usdt.trace).toMatchObject({
      scoreAdjustments: [{ kind: "market-anchor-longevity", configuredPoints: 12, appliedPoints: 12 }],
    });
    expect(usdt.trace.deploymentAdjustments).not.toContainEqual(
      expect.objectContaining({ failureDomainKey: "chain:tron" }),
    );
    // Independently reviewed bridge representations still price their own risks.
    expect(usdt.trace.deploymentAdjustments).toEqual(expect.arrayContaining([
      expect.objectContaining({
        exposureKey: "deployment-slice:bsc:0x55d398326f99059ff775485246999027b3197955",
        exposedScore: 45,
        riskEventKey: expect.stringContaining("deployment-event:peripheral-bridge:"),
      }),
      expect.objectContaining({
        exposureKey: "deployment-slice:fantom:0x049d68029688eabf473097a2fc38ef61633a3c7a",
        exposedScore: 25,
        riskEventKey: expect.stringContaining("deployment-event:active-control-incident:"),
      }),
    ]));
    // The publication maximum can truncate the visible lift; downstream claims
    // inherit the ordinary score, not the capped published score minus 12.
    expect(usdt.trace.inheritableScore).toBe(usdt.trace.scoreAdjustments[0]!.publishedScoreBefore);
    expect(usdt.trace.inheritableScore).toBeLessThan(usdt.trace.finalScore!);

    const childFacts = factsById.get("susdt-spark")!;
    // The 2026-09-29 re-curation measured the spUSDT vault on-chain (block
    // 26079396): the 19.59% idle USDT slice is a live-mapped wrapper claim,
    // while only the 80.41% deployed strategy basket stays a non-link.
    expect(childFacts.dependencies).toMatchObject({
      source: "variant",
      baseSource: "live-reserve",
      dependencyFromLive: true,
      fallbackReason: null,
      rejectionReasons: [{ sliceIndex: 1, reason: "non-link" }],
      edges: [{ upstreamAssetId: "usdt-tether", dependencyType: "wrapper", economicRole: "serial-claim", weight: 1 }],
    });
    expect(childFacts.dependencies.mappedLiveReserveWeight).toBeCloseTo(0.19590965651347, 12);

    const child = evaluatedById.get("susdt-spark")!;
    expect(child.dependencyInputs.serial).toMatchObject([
      { upstreamAssetId: "usdt-tether", score: usdt.trace.inheritableScore, blocked: false },
    ]);
    expect(child.trace.wrapperParentLimit).toMatchObject({ parentScore: usdt.trace.inheritableScore });
    expect(child.trace.scoreAdjustments).not.toContainEqual(
      expect.objectContaining({ kind: "market-anchor-longevity" }),
    );
  });

  it("retains the market-anchor premium while USDT's only open event is a premium", () => {
    const { factsById, evaluatedById } = evaluateCapture(directionalCapture({ discountPeakBps: null }));

    expect(factsById.get(USDT_ID)!.peg).toMatchObject({ activeDepeg: false, activeDepegBps: null });
    const usdt = evaluatedById.get(USDT_ID)!;
    expect(usdt.trace.scoreAdjustments).toContainEqual(
      expect.objectContaining({ kind: "market-anchor-longevity", configuredPoints: 12, appliedPoints: 12 }),
    );
    expect(usdt.trace.caps.map((cap) => cap.source)).not.toContain("active-depeg");
  });

  it("withholds the market-anchor premium when USDT's open event is a discount", () => {
    const { factsById, evaluatedById } = evaluateCapture(directionalCapture({ discountPeakBps: 1_200 }));

    expect(factsById.get(USDT_ID)!.peg).toMatchObject({ activeDepeg: true, activeDepegBps: 1_200 });
    const usdt = evaluatedById.get(USDT_ID)!;
    expect(usdt.trace.scoreAdjustments ?? []).not.toContainEqual(
      expect.objectContaining({ kind: "market-anchor-longevity" }),
    );
    expect(usdt.trace.caps).toContainEqual(
      expect.objectContaining({ source: "active-depeg", kind: "active-depeg:d", limit: 49 }),
    );
  });
});

// Frozen producer rows for usdt-tether and usdc-circle, originally captured
// on 2026-07-13 and coherently reclocked to 2026-11-02, past the registry's
// 2026-10-30 USDT BDO Q3 attestation pin and 2026-11-01 custody recheck.
// Access evidence
// available at that clock is frozen alongside the producer rows;
// other registry evidence still exercises current adapters.
// This guards the July 13 rescue against compiler changes silently removing
// rateable major issuers, without admitting later reviews at a historical clock.
describe("Safety Score v9 rateable regression fixture", () => {
  it("keeps the frozen major-issuer capture rateable end to end", () => {
    const fixedInput = createReportCardsFixedInput(miniCapture.draft);
    const artifact = buildSafetyScoreV9ReplayArtifact({
      fixedInput,
      extension: buildSafetyScoreV9BaselineExtension(fixedInput, { metaById: capturedAccessMetaById }),
      publishedAtSec: miniCapture.publishedAtSec,
    });
    const cards = artifact.pipeline.candidate.cards;
    expect(cards.map((card) => card.id).sort()).toEqual(["usdc-circle", "usdt-tether"]);
    for (const card of cards) {
      expect(card.ratingStatus, `${card.id}: ${JSON.stringify(card.nrReasons)}`).toBe("rated");
      expect(card.score).not.toBeNull();
    }
    const usdc = cards.find((card) => card.id === "usdc-circle")!;
    // The frozen producer still carries the obsolete unkeyed SIFI/other-bank
    // split. Neither row may borrow the aggregate bank's reviewed identity.
    expect(usdc.pillars.backing.score).toBeGreaterThan(0);
    expect(usdc.pillars.backing.score).toBeLessThan(100);
    expect(usdc.reasonCodes).toContain("material-reserve-slice-unstructured");
  });

  it("admits the period-matched aggregate-bank fallback when Circle live reserves are absent", () => {
    const draft = structuredClone(miniCapture.draft);
    delete draft.liveReserveMap["usdc-circle"];
    delete draft.liveReserveProvenanceMap["usdc-circle"];
    const fixedInput = createReportCardsFixedInput(draft);
    const artifact = buildSafetyScoreV9ReplayArtifact({
      fixedInput,
      extension: buildSafetyScoreV9BaselineExtension(fixedInput, { metaById: capturedAccessMetaById }),
      publishedAtSec: miniCapture.publishedAtSec,
    });
    const usdc = artifact.pipeline.candidate.cards.find((card) => card.id === "usdc-circle")!;
    expect(usdc.grade).not.toBe("NR");
    expect(usdc.nrReasons).toEqual([]);
    const evaluated = artifact.pipeline.evaluatedSet.assets.find((asset) => asset.assetId === "usdc-circle")!;
    expect(evaluated.backing.contributions.some((row) =>
      row.source === "reserve-exposure" && row.score !== null && row.score > 0 && row.effectiveScoringWeight > 0,
    )).toBe(true);
  });
});

function replay() {
  const fixedInput = createReportCardsFixedInput(productionCapture.draft);
  const pipeline = buildSafetyScoreV9Candidate({
    fixedInput, publishedAtSec: productionCapture.publishedAtSec,
    // Common-mode publication uses the captured blacklist evidence, not optional
    // transfer overlays researched after this historical capture's clock.
    registry: { metaById: capturedAccessMetaById, reviewedTransferFacts: new Map() },
  });
  const publication = pipeline.candidate;
  const report = projectSafetyScoreV9PublicationToPublicSnapshot(publication, {
    schemaVersion: 2, status: "current", acceptedPublicationGenerationId: publication.publicationGenerationId,
    acceptedAtSec: publication.publishedAtSec, attemptedAtSec: publication.publishedAtSec, heldSinceSec: null, reasons: [],
  });
  return { pipeline, report };
}

describe("V9 common-mode publication", () => {
  let publication: ReturnType<typeof replay>;
  let warnings: unknown[][];

  beforeAll(() => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      publication = replay();
      warnings = [...warning.mock.calls];
    } finally {
      warning.mockRestore();
    }
  });

  it("does not warn or mark ordinary diagnostic and pillar-only signals as incomplete", () => {
    expect(publication.report.commonModeGroups!.filter((group) => group.pricedEffectsIncomplete)).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it("publishes the evaluator's group membership and retains the already-priced effects", () => {
    const { pipeline, report } = publication;
    expect(report.commonModeGroups?.map(({ id, memberAssetIds }) => ({ id, memberAssetIds }))).toEqual(
      pipeline.evaluatedSet.dependencyPlan.commonModeGroups.map((group) => ({
        id: `${group.failureDomain.kind}:${group.failureDomain.key}`,
        memberAssetIds: [...new Set(group.members.map((member) => member.assetId))].sort(),
      })).filter((group) => group.memberAssetIds.length >= 2),
    );
    for (const group of report.commonModeGroups!) {
      const expectedPricedAssetIds = group.memberAssetIds.filter((assetId) => {
        const trace = pipeline.evaluatedSet.assets.find((asset) => asset.assetId === assetId)!.trace;
        return trace.deploymentAdjustments.some((adjustment) => adjustment.failureDomainKey === group.id);
      });
      expect((group.pricedEffects ?? []).map((effect) => effect.assetId)).toEqual(expectedPricedAssetIds);
      for (const effect of group.pricedEffects ?? []) {
        const card = resolveV9PublicWitnessTexts(report.cards.find((asset) => asset.id === effect.assetId)!);
        expect(effect.capIndices).toEqual([]);
        expect(effect.deploymentAdjustmentIndices.length).toBeGreaterThan(0);
        for (const index of effect.deploymentAdjustmentIndices) {
          expect(card.scoreTrace.deploymentRisk.adjustments[index].failureDomainKey).toBe(group.id);
        }
      }
    }
  });

  it("preserves exact priced-effect references across interned and resolved public cards", () => {
    const { pipeline, report } = publication;
    const results = pipeline.evaluatedSet.assets.map((asset) => ({ ...asset, policy: V9_CANDIDATE_POLICY_V1 }));
    const expected = projectSafetyScoreV9CommonModeGroups(
      pipeline.evaluatedSet.dependencyPlan.commonModeGroups, results,
      report.cards,
    );
    expect(projectSafetyScoreV9CommonModeGroups(
      pipeline.evaluatedSet.dependencyPlan.commonModeGroups, results, pipeline.candidate.cards,
    )).toEqual(expected);
    expect(report.commonModeGroups).toEqual(expected);
  });


  it("parses the real candidate to public mapper path with typed wrapper provenance", () => {
    const { pipeline, report } = publication;
    const serial = report.dependencyGraph.edges.find((edge) => edge.to === "susdt-spark" && edge.kind === "serial")!;
    expect(serial).toMatchObject({ dependencyType: "wrapper", wrapperForm: "native-staked", provenance: expect.any(Object) });
    expect(ReportCardsV9CurrentResponseSchema.parse(report).cards).toEqual(pipeline.candidate.cards.map(projectKeyedExitBreakdown).map((card) => resolveV9PublicWitnessTexts(card)));
    const changed = structuredClone(report);
    changed.dependencyGraph.edges[0].to = "wrong-dependent";
    expect(ReportCardsV9CurrentResponseSchema.safeParse(changed).success).toBe(false);
    // Basket edges depend on current reserve curation admitted at the capture
    // clock, so the edge count varies; a repeated edge always breaks ordering.
    const unsorted = structuredClone(report);
    unsorted.dependencyGraph.edges.push(structuredClone(unsorted.dependencyGraph.edges[0]));
    expect(ReportCardsV9CurrentResponseSchema.safeParse(unsorted).success).toBe(false);
  });

  it("rejects retired report families instead of interpreting absent census fields as current", () => {
    const { report } = publication;
    const legacy = { ...report };
    delete legacy.commonModeGroups;
    expect(ReportCardsV9CurrentResponseSchema.safeParse({ ...legacy, schemaVersion: 5 }).success).toBe(false);
    expect(ReportCardsV9CurrentResponseSchema.safeParse({ ...report, schemaVersion: 6 }).success).toBe(false);
    expect(ReportCardsV9CurrentResponseSchema.safeParse({ ...report, schemaVersion: 7 }).success).toBe(false);
    expect(ReportCardsV9CurrentResponseSchema.safeParse(report).success).toBe(true);
  });

  it("does not publish multiple paths on one asset as a shared failure domain", () => {
    expect(projectSafetyScoreV9CommonModeGroups([{
      failureDomain: { kind: "reserve-custodian", key: "bank" },
      members: [
        { assetId: "alpha", owner: "backing", pathKey: "cash" },
        { assetId: "alpha", owner: "backing", pathKey: "bonds" },
      ],
    }], [], [])).toEqual([]);
  });

  it("rejects duplicate and out-of-order domain, membership and effect references", () => {
    const group = {
      id: "reserve-custodian:bank", kind: "reserve-custodian", key: "bank", memberAssetIds: ["alpha", "beta"],
      pricedEffects: [{ assetId: "alpha", capIndices: [0, 1], deploymentAdjustmentIndices: [] }],
    };
    expect(SafetyScoreV9CommonModeGroupsSchema.parse([group])).toEqual([group]);
    for (const invalid of [
      [group, group],
      [{ ...group, id: "reserve-custodian:z", key: "z" }, group],
      [{ ...group, memberAssetIds: ["beta", "alpha"] }],
      [{ ...group, memberAssetIds: ["alpha", "alpha"] }],
      [{ ...group, memberAssetIds: ["alpha"] }],
      [{ ...group, pricedEffects: [group.pricedEffects[0], group.pricedEffects[0]] }],
      [{ ...group, pricedEffects: [{ ...group.pricedEffects[0], capIndices: [1, 0] }] }],
      [{ ...group, pricedEffects: [{ ...group.pricedEffects[0], capIndices: [0, 0] }] }],
      [{ ...group, pricedEffects: [{ ...group.pricedEffects[0], capIndices: [] }] }],
    ]) {
      expect(SafetyScoreV9CommonModeGroupsSchema.safeParse(invalid).success).toBe(false);
    }
  });
});

/**
 * VERITAS-II route- and reserve-coverage repros. Consolidated from
 * `safety-score-v9-veritas-2-route-coverage-repros.test.ts` and
 * `safety-score-v9-veritas-2-reserve-threshold-repros.test.ts`; every assertion
 * and finding name is preserved verbatim.
 */

const ASSET_ID = "usdc-circle";

function freshDraft(): ReportCardsFixedInputDraft {
  return structuredClone(miniCapture.draft);
}

function compileAsset(draft: ReportCardsFixedInputDraft) {
  const fixedInput = createReportCardsFixedInput(draft);
  const extension = buildSafetyScoreV9BaselineExtension(fixedInput, {
    metaById: capturedAccessMetaById, reviewedTransferFacts: new Map(),
  });
  const factSet = compileSafetyScoreV9FactSetFromFixedInput(fixedInput, extension);
  return {
    asset: factSet.assets.find((candidate) => candidate.assetId === ASSET_ID)!,
    evaluated: evaluateV9FactSet(factSet, V9_CANDIDATE_POLICY_V1).assets.find(
      (candidate) => candidate.assetId === ASSET_ID,
    )!,
  };
}

describe("VERITAS-II finding stale known-empty DEX coverage is treated as current", () => {
  it("retains the DEX observation time and bounds a stale empty surface", () => {
    const draft = freshDraft();
    const observedAtSec = draft.clockSec - 100_000;
    draft.dexGenerationId = `dex-liquidity-${observedAtSec}`;
    draft.liquidityStale = true;
    draft.inputFreshness.dexLiquidity = {
      updatedAt: observedAtSec,
      ageSeconds: draft.clockSec - observedAtSec,
      stale: true,
    };
    for (const row of Object.values(draft.dexLiqMap)) row.updatedAt = observedAtSec;

    const dex = draft.dexLiqMap[ASSET_ID]!;
    dex.exitRouteObservations = [];
    dex.exitRouteObservationCoverage = {
      status: "populated",
      capabilityMatrixVersion: "veritas-ii-known-empty-v1",
      retainedPoolCount: 0,
      observationCount: 0,
      scoreEligibleObservationCount: 0,
      scoreEligiblePoolCount: 0,
      unsupportedPoolCount: 0,
      evidenceCounts: {},
      unsupportedReasons: {},
    };
    delete draft.redemptionBackstopMap[ASSET_ID];
    const chainSupplyUsd = Object.values(draft.chainCirculatingById[ASSET_ID]!)
      .reduce((total, row) => total + row.current, 0);
    draft.dexDeploymentSupplyCoverageById[ASSET_ID] = {
      totalSupplyUsd: chainSupplyUsd,
      observedSupplyUsd: 0,
      verifiedNoPoolsSupplyUsd: chainSupplyUsd,
      providerInaccessibleSupplyUsd: 0,
      unknownSupplyUsd: 0,
      observedSupplyRatio: 0,
      verifiedNoPoolsSupplyRatio: 1,
      providerInaccessibleSupplyRatio: 0,
      unknownSupplyRatio: 0,
      unknownChains: [],
    };

    // This isolates a DEX-only census; a separately documented issuer channel
    // would correctly prevent a whole-Exit negative and add independent evidence.
    const originalGetConfig = redemptionBackstops.getRedemptionBackstopConfig;
    const configFixture = vi.spyOn(redemptionBackstops, "getRedemptionBackstopConfig")
      .mockImplementation((id) => id === ASSET_ID ? null : originalGetConfig(id));
    try {
    const { asset, evaluated } = compileAsset(draft);
    const evidence = asset.evidence.find((reference) =>
      reference.sourceId === "report-cards-dex-route-observation" &&
      asset.exitStatus.evidenceRefIds.includes(reference.evidenceId),
    )!;

    expect(evidence.observedAtSec).toBe(observedAtSec);
    expect(evidence.freshness.state).toBe("stale");
    // This retained provider census is not aggregate-reconciled/exhaustive;
    // stale local emptiness cannot promote it to a global observed-empty book.
    expect(asset.exitStatus.observationState).toBe("bounded-unknown");
    expect(evaluated.exit.score).toBe(V9_CANDIDATE_POLICY_V1.policy.semantic.unknownQuality.exit.U);
    } finally {
      configFixture.mockRestore();
    }
  });
});

describe("VERITAS-II finding a diagnostic redemption route completes unknown DEX coverage", () => {
  it("keeps an unknown zero-pool surface bounded when only a score-ineligible route exists", () => {
    const draft = freshDraft();
    const dex = draft.dexLiqMap[ASSET_ID]!;
    dex.exitRouteObservations = [];
    dex.exitRouteObservationCoverage = {
      status: "unknown",
      capabilityMatrixVersion: "veritas-ii-unknown-surface-v1",
      retainedPoolCount: 0,
      observationCount: 0,
      scoreEligibleObservationCount: 0,
      scoreEligiblePoolCount: 0,
      unsupportedPoolCount: 0,
      evidenceCounts: {},
      unsupportedReasons: {},
    };

    const { asset, evaluated } = compileAsset(draft);

    expect(asset.exitRoutes).toHaveLength(1);
    expect(asset.exitRoutes[0]!.scoreEligible).toBe(false);
    expect(asset.exitStatus.observationState).toBe("bounded-unknown");
    expect(evaluated.exit.score).toBe(V9_CANDIDATE_POLICY_V1.policy.semantic.unknownQuality.exit.U);
    expect(evaluated.exit.reasons).toContain("missing-same-notional-route");
    expect(evaluated.scoreInput.pillars.exit.adverseAttribution).toEqual([]);
    expect(evaluated.exit.reasons).not.toContain("no-viable-exit-path");
  });
});

function knownStatus(evidenceId: string): V9FactStatusV2 {
  return {
    applicability: { state: "required", policyRuleId: "veritas-ii.required", rationale: null, gapId: null },
    observationState: "known",
    evidenceRefIds: [evidenceId],
    gapIds: [],
  };
}

function reserveExposure(args: {
  key: string;
  weight: number;
  assetClass: V9ReserveExposureFactV2["assetClass"];
  issuer: string;
  trackedAssetId?: string | null;
}): V9ReserveExposureFactV2 {
  return {
    exposureKey: args.key,
    classificationKey: `class:${args.key}`,
    sourceGenerationId: "reserves:veritas-ii",
    provenance: "live",
    status: knownStatus(`evidence:${args.key}`),
    name: args.key,
    weight: args.weight,
    trackedAssetId: args.trackedAssetId ?? null,
    assetClass: args.assetClass,
    issuerOrObligorKey: args.issuer,
    riskFactors: [],
    liquidityHorizon: "immediate",
    maturityDaysMax: args.assetClass === "cash" ? 0 : null,
    failureDomains: [{ kind: "reserve-issuer", key: args.issuer }],
  };
}

function reserveAsset(
  reserveExposures: readonly V9ReserveExposureFactV2[],
  resolvedUpstreamExposures: readonly V9ResolvedUpstreamExposure[] = [],
): V9BackingAssetInput {
  return {
    assetId: "veritas-ii-credit",
    reserveStatus: knownStatus("evidence:reserve-envelope"),
    reserveExposures,
    gaps: [],
    resolvedUpstreamExposures,
  };
}

function scoreBacking(result: ReserveEvaluation) {
  const evidenceLevel = result.unresolved.some((reason) => reason.treatment !== "diagnostic")
    ? ("limited" as const)
    : ("strong" as const);
  return scoreV9Input(
    {
      assetId: "veritas-ii-credit",
      pillars: { backing: result.score, exit: 95, control: 95 },
      pegScore: 100,
      pegApplicable: true,
      evidenceLevel,
      trackRecordMonths: 48,
      activeDepegBps: null,
      parentRequired: false,
      parentScore: null,
      structuralSignals: result.structuralReasons.map((reason) => ({
        kind: reason.kind,
        severity: reason.severity,
        reason: `${reason.kind} at ${reason.pathKey}`,
        ...(reason.materialShare === null ? {} : { materialSharePct: reason.materialShare * 100 }),
        failureDomainKeys: reason.failureDomains.map((domain) => `${domain.kind}:${domain.key}`),
        evidence: [],
      })),
      unresolved: result.unresolved.map((reason) => ({
        code: reason.code,
        reason: `${reason.code} at ${reason.pathKey}`,
        critical: false,
        cause: reason.cause ?? "U",
        responsibility: reason.responsibility ?? "unresearched",
      })),
    },
    V9_CANDIDATE_POLICY_V1,
  );
}

describe("VERITAS-II finding named rows evade same-issuer speculative-credit materiality", () => {
  it("keeps a 12% private-credit issuer material after it is split into three 4% rows", () => {
    const direct = evaluateV9ReserveExposures(
      reserveAsset([
        reserveExposure({ key: "cash", weight: 0.88, assetClass: "cash", issuer: "issuer:cash" }),
        reserveExposure({ key: "credit", weight: 0.12, assetClass: "private-credit", issuer: "issuer:borrower" }),
      ]),
      V9_CANDIDATE_POLICY_V1,
    );
    const split = evaluateV9ReserveExposures(
      reserveAsset([
        reserveExposure({ key: "cash", weight: 0.88, assetClass: "cash", issuer: "issuer:cash" }),
        ...["a", "b", "c"].map((suffix) =>
          reserveExposure({
            key: `credit-${suffix}`,
            weight: 0.04,
            assetClass: "private-credit",
            issuer: "issuer:borrower",
          }),
        ),
      ]),
      V9_CANDIDATE_POLICY_V1,
    );

    expect(scoreBacking(direct)).toMatchObject({ finalScore: 59, finalGrade: "C" });
    expect(split.score).toBe(direct.score);
    expect(split.structuralReasons).toContainEqual(
      expect.objectContaining({ kind: "speculative-credit", severity: "high", materialShare: 0.12 }),
    );
    expect(scoreBacking(split).finalScore).toBeLessThanOrEqual(scoreBacking(direct).finalScore!);
  });
});

describe("VERITAS-II finding exact threshold disagrees on dependency treatment and structural cap", () => {
  it("keeps an exact 10% unavailable upstream material without inventing an adverse cap", () => {
    const weights = [0.001, 0.009, 0.09];
    expect(weights.reduce((sum, weight) => sum + weight, 0)).toBeLessThan(0.1);
    const tracked = weights.map((weight, index) =>
      reserveExposure({
        key: `upstream-${index}`,
        weight,
        assetClass: "stablecoin",
        issuer: "issuer:upstream",
        trackedAssetId: "shared-upstream",
      }),
    );
    const result = evaluateV9ReserveExposures(
      reserveAsset(
        [reserveExposure({ key: "cash", weight: 0.9, assetClass: "cash", issuer: "issuer:cash" }), ...tracked],
        tracked.map((exposure) => ({
          exposureKey: exposure.exposureKey,
          upstreamAssetId: "shared-upstream",
          score: null,
          evidenceLevel: "insufficient",
          reasonCodes: ["nonmaterial-dependency-unavailable"],
          failureDomains: [],
        })),
      ),
      V9_CANDIDATE_POLICY_V1,
    );
    const trace = scoreBacking(result);

    expect(result.structuralReasons).toEqual([]);
    expect(result.unresolved).toContainEqual(
      expect.objectContaining({ code: "material-dependency-unavailable", treatment: "pillar", cause: "U" }),
    );
    expect(trace.finalGrade).not.toBe("NR");
    expect(trace.finalGrade).not.toBe("F");
    expect(trace.adverseAttribution).toEqual([]);
    expect(trace.caps).toEqual([]);
  });
});
