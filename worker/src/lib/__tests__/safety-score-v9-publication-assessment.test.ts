import { describe, expect, it } from "vitest";
import type { SafetyScoreV9CurrentResponse } from "@shared/types/safety-score-v9-public";
import { makeWorkerV9Card } from "../../test-helpers/report-cards-v9";
import {
  assessV9Publication,
  buildSafetyScoreV9AcceptedPublicationBaseline,
  expiredMeasuredExitAssetIds,
  expiredMeasuredExitAssetIdsFromRoutes,
  projectExpiredMeasuredExitRoutes,
  resolveMeasuredExitExpiry,
  AcceptedPublicationBaselineSchema,
  V9PublicationInputHealthSchema,
  type V9PublicationInputHealth,
} from "../safety-score-v9/publication-assessment";
import { canonicalV9RouteKey, computeV9FactSetDigest } from "@shared/lib/safety-score-v9/facts";
import type { ExitRouteObservation } from "@shared/types/exit-route";
import { makeV9FixedInput, v9TestClockSec } from "../../test-helpers/v9-fixed-input";
import { buildSafetyScoreV9RouteReviews } from "../safety-score-v9/extension-routes";
import { SAFETY_SCORE_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/constants";
import { iterateEvidenceResponsibilityFacts } from "@shared/types/safety-score-v9-public-evidence-facts";
import { resolveCauseGapId } from "@shared/types/safety-score-v9-public-cause-gaps";
import { evaluateV9FactSet } from "@shared/lib/safety-score-v9/evaluate-set";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { createV9FactGapV3 } from "@shared/lib/safety-score-v9/reasons";
import { createReportCardsFixedInput } from "../../test-helpers/report-cards-fixed-input";
import { buildSafetyScoreV9Candidate } from "../safety-score-v9/candidate";
import { ECONOMIC_PARTITION_V1 } from "@shared/lib/safety-score-v9/economic-partition";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";

const digest = (character: string) => character.repeat(64);

function candidate(
  cards:
    | SafetyScoreV9CurrentResponse["cards"][number]
    | SafetyScoreV9CurrentResponse["cards"] = makeWorkerV9Card({
      id: "alpha",
      score: 80,
      grade: "A-",
    }),
): SafetyScoreV9CurrentResponse {
  const cardList = Array.isArray(cards) ? cards : [cards];
  const notRatedIds = cardList
    .filter((card) => card.grade === "NR")
    .map((card) => card.id);
  const pipelineGapIds = cardList.filter((card) => card.ratingStatus === "pipeline-gap").map((card) => card.id);
  return {
    model: "v9-critical-path",
    schemaVersion: 8,
    openEvidence: {
      semantics: "open-question-v1",
      totals: { questions: 0, open: 0, issuer: 0, documentation: 0, obligations: 0 },
      owners: [], reasons: [],
      documentation: { questions: 0, datums: 0, facts: 0, reasons: [] },
      issuer: { questions: 0, assets: 0, oldestReviewedAtSec: null, newestReviewedAtSec: null },
      byCard: [],
    },
    lifecycle: "active",
    candidateId: `v9-rc-1`,
    policyVersion: "9.0",
    publicationGenerationId: "report-cards:v9:v1:test",
    baseInputGenerationId: `report-cards-input:v1:${digest("a")}`,
    factSetDigest: digest("b"),
    resultDigest: digest("c"),
    policy: { id: "safety-score-v9", semanticDigest: digest("d") },
    evaluationBuildDigest: digest("e"),
    sourceGenerations: { registry: "registry:test" },
    asOfSec: 1_700_000_000,
    publishedAtSec: 1_700_000_030,
    completeness: {
      expectedCount: cardList.length,
      ratedCount: cardList.length - notRatedIds.length - pipelineGapIds.length,
      notRatedCount: notRatedIds.length,
      notRatedIds,
      pipelineGapCount: pipelineGapIds.length, pipelineGapIds,
    },
    cards: cardList,
    foreignCauseGaps: [],
  };
}

function acceptedPublication(value = candidate()) {
  return buildSafetyScoreV9AcceptedPublicationBaseline(value);
}

function currentInputHealth(): V9PublicationInputHealth {
  return {
    dex: {
      state: "current",
      generationId: "dex-liquidity-1700000000",
      updatedAtSec: 1_700_000_000,
    },
    redemption: {
      state: "current",
      generationId: "redemption:test",
      updatedAtSec: 1_700_000_000,
    },
    liveReserves: { state: "available", coverageRatio: 1 },
  };
}

function producerFailedCard(args: { id?: string; score: number | null; grade: SafetyScoreV9CurrentResponse["cards"][number]["grade"] }) {
  return makeWorkerV9Card({ id: args.id ?? "alpha", score: null, grade: null, ratingStatus: "pipeline-gap" });
}

describe("Safety Score V9 publication assessment", () => {
  function measuredHistoryFixture() {
    const clockSec = 1_700_000_000;
    const fixedInput = makeV9FixedInput({ assetId: "alpha", clockSec });
    const observation = fixedInput.dexLiqMap.alpha!.exitRouteObservations![0]!;
    observation.evidenceKind = "measured-executable-depth";
    observation.confidence = "high";
    observation.observationHistory = {
      completeProducerCycleCount: 2,
      successfulObservationCount: 2,
      consecutiveSuccessCount: 2,
      observationWindowStartedAt: clockSec - 1_800,
      observationWindowEndedAt: clockSec,
      latestOperationalFailureAt: null,
      conservativeStatistic: "pointwise-minimum",
      conservativeCapacityCurve: observation.capacityCurve ?? [{
        requestedNotionalUsd: observation.requestedNotionalUsd,
        maxCostBps: observation.maxCostBps,
        executableUsd: observation.executableUsd,
        completionRatio: observation.completionRatio,
      }],
    };
    const card = makeWorkerV9Card({ id: "alpha", score: 81, grade: "A-" });
    card.breakdowns!.exit.primaryRoute!.key = canonicalV9RouteKey("dex", fixedInput.dexGenerationId, observation.routeId);
    // One affected root among 20 assets is below the ordinary partial gate.
    const publication = candidate([card, ...Array.from({ length: 19 }, (_, i) => makeWorkerV9Card({ id: `other-${i}` }))]);
    return { fixedInput, observation, card, publication, clockSec };
  }

  it("detects an expired mature quote window until refreshed evidence enters the exact input", () => {
    const { fixedInput, observation, publication, clockSec } = measuredHistoryFixture();
    // Stale-input detection must not depend on a prior score or build identity.
    const detect = () => expiredMeasuredExitAssetIds(fixedInput, publication);
    fixedInput.clockSec = clockSec + 10_800;
    expect(buildSafetyScoreV9RouteReviews(fixedInput, "alpha")[0]!.modelConfidence).toBe("high");
    expect(detect()).toEqual([]);
    fixedInput.clockSec++;
    expect(buildSafetyScoreV9RouteReviews(fixedInput, "alpha")[0]!.modelConfidence).toBe("medium");
    expect(detect()).toEqual(["alpha"]);

    // Recovery in the quote table cannot refresh a still-reused liquidity snapshot.
    const recoveredQuote = structuredClone(observation);
    recoveredQuote.observationHistory!.observationWindowEndedAt = fixedInput.clockSec;
    expect(detect()).toEqual(["alpha"]);
    fixedInput.dexLiqMap.alpha!.exitRouteObservations = [recoveredQuote];
    expect(buildSafetyScoreV9RouteReviews(fixedInput, "alpha")[0]!.modelConfidence).toBe("high");
    expect(detect()).toEqual([]);
  });

  it("publishes an expired asset as a quarantined stub instead of holding unrelated ratings (10.35)", () => {
    const { fixedInput, publication } = measuredHistoryFixture();
    fixedInput.clockSec += 10_801;
    const expired = expiredMeasuredExitAssetIds(fixedInput, publication);
    expect(expired).toEqual(["alpha"]);
    const input = { inputHealth: currentInputHealth(), acceptedPublication: null, coverageFloors: [], expiredMeasuredExitAssetIds: expired };
    // Detection without quarantine fails closed rather than publishing the stale rating.
    expect(() => assessV9Publication({ ...input, candidate: publication })).toThrow("alpha is not quarantined");
    const quarantined = candidate([producerFailedCard({ id: "alpha", score: null, grade: null }), ...publication.cards.slice(1)]);
    expect(assessV9Publication({
      ...input, candidate: quarantined, quarantinedAssetIds: ["alpha"], quarantineAffectedAssetIds: ["alpha"],
    })).toEqual({ decision: "publish", reasons: [], affectedAssetIds: ["alpha"] });
    // Dependents join the census: more than 10% affected still holds the cohort.
    expect(assessV9Publication({
      ...input, candidate: quarantined, quarantinedAssetIds: ["alpha"],
      quarantineAffectedAssetIds: ["alpha", "other-0", "other-1"],
    })).toMatchObject({ decision: "hold", reasons: [{ code: "producer-failed-pipeline-gap" }, {}, {}] });
  });

  it("retains witnesses on stubs until fresh same-route evidence, and never on absent rows (10.35)", () => {
    const { fixedInput, observation, card, publication, clockSec } = measuredHistoryFixture();
    publication.sourceGenerations.dex = fixedInput.dexGenerationId;
    fixedInput.clockSec = clockSec + 10_801;
    const first = resolveMeasuredExitExpiry(projectExpiredMeasuredExitRoutes(fixedInput), publication, null);
    const witness = {
      routeId: observation.routeId, dexGenerationId: fixedInput.dexGenerationId,
      observationWindowEndedAt: clockSec, freshnessMaxSec: 10_800,
    };
    expect(first).toEqual({ assetIds: ["alpha"], witnessesByAssetId: { alpha: [witness] } });
    const stubbed = candidate([producerFailedCard({ id: "alpha", score: null, grade: null }), ...publication.cards.slice(1)]);
    const baseline = buildSafetyScoreV9AcceptedPublicationBaseline(stubbed, first.witnessesByAssetId);

    // Next cycle: an alternate route is selected and the stale former route is
    // no longer in the card. The stub carries no route identity; the witness does.
    fixedInput.clockSec += 3_600;
    fixedInput.dexGenerationId = "dex-liquidity-next";
    card.breakdowns!.exit.primaryRoute!.key = "redemption:next:issuer";
    const next = candidate([card, ...publication.cards.slice(1)]);
    const routes = () => projectExpiredMeasuredExitRoutes(fixedInput);
    expect(resolveMeasuredExitExpiry(routes(), next, baseline).witnessesByAssetId).toEqual({ alpha: [witness] });
    // The rollback detector reads the same witnesses, so a restored global hold still holds.
    expect(expiredMeasuredExitAssetIdsFromRoutes(routes(), next, baseline)).toEqual(["alpha"]);
    // An absent row, or a same-route window that is newer but still expired, does not clear it.
    const rows = fixedInput.dexLiqMap;
    fixedInput.dexLiqMap = {};
    expect(resolveMeasuredExitExpiry(routes(), next, baseline).assetIds).toEqual(["alpha"]);
    fixedInput.dexLiqMap = rows;
    observation.observationHistory!.observationWindowEndedAt = fixedInput.clockSec - 10_801;
    expect(resolveMeasuredExitExpiry(routes(), next, baseline).assetIds).toEqual(["alpha"]);
    // Fresh same-route evidence (success or adverse) resolves the witness.
    observation.observationHistory!.observationWindowEndedAt = fixedInput.clockSec - 10_800;
    expect(resolveMeasuredExitExpiry(routes(), next, baseline)).toEqual({ assetIds: [], witnessesByAssetId: {} });
  });

  it("validates retained witnesses against the baseline cohort and chronology", () => {
    const { card, clockSec } = measuredHistoryFixture();
    const publication = candidate([card, makeWorkerV9Card({ id: "beta" })]);
    const stubbed = candidate([producerFailedCard({ id: "alpha", score: null, grade: null }), makeWorkerV9Card({ id: "beta" })]);
    const witness = { routeId: "route", dexGenerationId: "dex-liquidity-1", observationWindowEndedAt: clockSec, freshnessMaxSec: 10_800 };
    const parse = (value: unknown) => AcceptedPublicationBaselineSchema.safeParse(value).success;
    expect(parse(buildSafetyScoreV9AcceptedPublicationBaseline(stubbed, { alpha: [witness] }))).toBe(true);
    // Absent witnesses keep the pre-10.35 baseline bytes.
    expect(buildSafetyScoreV9AcceptedPublicationBaseline(stubbed)).not.toHaveProperty("dexExpiryByAssetId");
    expect(parse(buildSafetyScoreV9AcceptedPublicationBaseline(publication, { alpha: [witness] }))).toBe(false);
    expect(parse(buildSafetyScoreV9AcceptedPublicationBaseline(stubbed, { missing: [witness] }))).toBe(false);
    expect(parse(buildSafetyScoreV9AcceptedPublicationBaseline(stubbed, {
      alpha: [{ ...witness, observationWindowEndedAt: stubbed.publishedAtSec + 1 }],
    }))).toBe(false);
    expect(parse(buildSafetyScoreV9AcceptedPublicationBaseline(stubbed, { alpha: [witness, witness] }))).toBe(false);
  });

  it("protects contributing backup routes, but ignores unused and zero-credit alternatives", () => {
    const { fixedInput, card, publication } = measuredHistoryFixture();
    fixedInput.clockSec += 10_801;
    const routeKey = card.breakdowns!.exit.primaryRoute!.key;
    card.breakdowns!.exit.primaryRoute!.key = "redemption:current:issuer";
    expect(expiredMeasuredExitAssetIds(fixedInput, publication)).toEqual([]);
    card.breakdowns!.exit.diversification = { routeKey, routeLabel: "Backup", bonus: 2 };
    expect(expiredMeasuredExitAssetIds(fixedInput, publication)).toEqual(["alpha"]);
    card.breakdowns!.exit.diversification.bonus = 0;
    expect(expiredMeasuredExitAssetIds(fixedInput, publication)).toEqual([]);
  });

  it("retains expired-route admission after the captured curves have been released", () => {
    const { fixedInput, publication } = measuredHistoryFixture();
    fixedInput.clockSec += 10_801;
    const routes = projectExpiredMeasuredExitRoutes(fixedInput);
    fixedInput.dexLiqMap = {};
    expect(expiredMeasuredExitAssetIdsFromRoutes(routes, publication)).toEqual(["alpha"]);
    expect(expiredMeasuredExitAssetIds(fixedInput, publication)).toEqual([]);
  });

  it.each(["primary", "backup"] as const)("keeps an expired former %s in the gate after a generation change and route reselection", (role) => {
    const { fixedInput, card, publication } = measuredHistoryFixture();
    publication.sourceGenerations.dex = fixedInput.dexGenerationId;
    if (role === "backup") {
      card.breakdowns!.exit.diversification = {
        routeKey: card.breakdowns!.exit.primaryRoute!.key, routeLabel: "Backup", bonus: 2,
      };
      card.breakdowns!.exit.primaryRoute!.key = "redemption:current:issuer";
    }
    const baseline = buildSafetyScoreV9AcceptedPublicationBaseline(publication);
    fixedInput.clockSec += 10_801;
    fixedInput.dexGenerationId = "dex-liquidity-next";
    card.breakdowns!.exit.primaryRoute!.key = "redemption:next:issuer";
    card.breakdowns!.exit.diversification = null;
    expect(expiredMeasuredExitAssetIds(fixedInput, publication, baseline)).toEqual([]);
    card.score = 79;
    card.grade = "B+";
    expect(expiredMeasuredExitAssetIds(fixedInput, publication, baseline)).toEqual(["alpha"]);
    publication.cards[0] = { ...card, score: null, grade: "NR", breakdowns: null };
    expect(expiredMeasuredExitAssetIds(fixedInput, publication, baseline)).toEqual(["alpha"]);
  });

  it("detects a rated-to-pipeline-gap transition when its former measured route expires", () => {
    const { fixedInput, publication, clockSec } = measuredHistoryFixture();
    publication.sourceGenerations.dex = fixedInput.dexGenerationId;
    const baseline = buildSafetyScoreV9AcceptedPublicationBaseline(publication);
    fixedInput.clockSec = clockSec + 10_801;
    fixedInput.dexGenerationId = "dex-liquidity-next";
    publication.cards[0] = producerFailedCard({ id: "alpha", score: null, grade: null });
    const expired = expiredMeasuredExitAssetIds(fixedInput, publication, baseline);
    expect(expired).toEqual(["alpha"]);
    expect(assessV9Publication({
      inputHealth: currentInputHealth(), candidate: publication,
      acceptedPublication: baseline, coverageFloors: [], expiredMeasuredExitAssetIds: expired,
      quarantinedAssetIds: ["alpha"],
    })).toEqual({ decision: "publish", reasons: [], affectedAssetIds: ["alpha"] });
  });

  it("rejects expired measured-route witnesses outside the candidate census", () => {
    const input = {
      inputHealth: currentInputHealth(), candidate: candidate(),
      acceptedPublication: null, coverageFloors: [],
    };
    expect(assessV9Publication(input).decision).toBe("publish");
    expect(() => assessV9Publication({
      ...input, expiredMeasuredExitAssetIds: ["missing-asset"],
    })).toThrow();
  });

  it("deduplicates stale DEX health and expired-route holds without dropping affected assets", () => {
    const { fixedInput, publication } = measuredHistoryFixture();
    fixedInput.clockSec += 10_801;
    const health = currentInputHealth();
    health.dex.state = "stale";
    publication.cards[0] = producerFailedCard({ id: "alpha", score: null, grade: null });
    // Whole-source staleness remains a global hold beside the asset-local quarantine.
    expect(assessV9Publication({
      inputHealth: health, candidate: publication, acceptedPublication: null, coverageFloors: [],
      expiredMeasuredExitAssetIds: ["alpha"], quarantinedAssetIds: ["alpha"],
    })).toEqual({ decision: "hold", reasons: [{ code: "dex-stale" }], affectedAssetIds: ["alpha"] });
  });

  it.each([
    (observation: ExitRouteObservation) => { observation.observationHistory = undefined; },
    (observation: ExitRouteObservation) => { observation.observationHistory!.successfulObservationCount = 1; },
    (observation: ExitRouteObservation) => { observation.evidenceKind = "reserve-based-amm-simulation"; },
    (observation: ExitRouteObservation) => { observation.confidence = "medium"; },
  ])("does not relabel never-mature or non-measured evidence as an expired mature producer window", (change) => {
    const { fixedInput, observation, publication } = measuredHistoryFixture();
    fixedInput.clockSec += 10_801;
    change(observation);
    expect(expiredMeasuredExitAssetIds(fixedInput, publication)).toEqual([]);
  });

  it("continues to admit fresh adverse measurements after deterministic failures reset maturity", () => {
    const { fixedInput, observation, publication, card } = measuredHistoryFixture();
    const baseline = buildSafetyScoreV9AcceptedPublicationBaseline(publication);
    observation.observationHistory!.successfulObservationCount = 0;
    observation.observationHistory!.consecutiveSuccessCount = 0;
    observation.executableUsd = 0;
    observation.completionRatio = 0;
    card.score = 70;
    card.grade = "B";
    expect(assessV9Publication({
      inputHealth: currentInputHealth(), candidate: publication,
      acceptedPublication: baseline, coverageFloors: [],
      expiredMeasuredExitAssetIds: expiredMeasuredExitAssetIds(fixedInput, publication),
    }).decision).toBe("publish");
  });

  it.each([
    ["dex-stale", { dex: { state: "stale" as const } }],
    ["dex-unavailable", { dex: { state: "unavailable" as const } }],
    [
      "redemption-stale",
      { redemption: { state: "stale" as const } },
    ],
    [
      "redemption-unavailable",
      { redemption: { state: "unavailable" as const } },
    ],
    [
      "live-reserves-unavailable",
      { liveReserves: { state: "unavailable" as const, coverageRatio: null } },
    ],
  ] as Array<
    [
      string,
      {
        dex?: { state: "stale" | "unavailable" };
        redemption?: { state: "stale" | "unavailable" };
        liveReserves?: { state: "unavailable"; coverageRatio: null };
      },
    ]
  >)("holds a known global input failure: %s", (code, patch) => {
    const health = currentInputHealth();
    const inputHealth = {
      ...health,
      ...(patch.dex
        ? { dex: { ...health.dex, ...patch.dex } }
        : {}),
      ...(patch.redemption
        ? { redemption: { ...health.redemption, ...patch.redemption } }
        : {}),
      ...(patch.liveReserves
        ? { liveReserves: patch.liveReserves }
        : {}),
    };
    expect(
      assessV9Publication({
        inputHealth,
        candidate: candidate(),
        acceptedPublication: acceptedPublication(),
        coverageFloors: [],
      }),
    ).toMatchObject({
      decision: "hold",
      reasons: [{ code }],
    });
  });

  it("holds fulfilled live-reserve coverage below the calibrated 60% floor", () => {
    const assess = (coverageRatio: number) =>
      assessV9Publication({
        inputHealth: {
          ...currentInputHealth(),
          liveReserves: { state: "available", coverageRatio },
        },
        candidate: candidate(),
        acceptedPublication: acceptedPublication(),
        coverageFloors: [],
      });

    // Production baseline 2026-09-17: 173/212 admitted (0.816).
    expect(assess(0.816).decision).toBe("publish");
    expect(assess(0.6).decision).toBe("publish");
    expect(assess(0.599)).toMatchObject({
      decision: "hold",
      reasons: [{ code: "live-reserves-coverage-below-floor" }],
    });
  });

  it("accepts raw live-reserve coverage above one when admitted rows exceed the current registry denominator", () => {
    expect(
      V9PublicationInputHealthSchema.parse({
        ...currentInputHealth(),
        liveReserves: { state: "available", coverageRatio: 1.01 },
      }).liveReserves.coverageRatio,
    ).toBe(1.01);
  });

  it("does not hold non-applicable redemption or unrelated cron failures", () => {
    expect(
      assessV9Publication({
        inputHealth: {
          ...currentInputHealth(),
          redemption: {
            state: "not-applicable",
            generationId: null,
            updatedAtSec: null,
          },
        },
        candidate: candidate(),
        acceptedPublication: acceptedPublication(),
        coverageFloors: [],
      }),
    ).toEqual({
      decision: "publish",
      reasons: [],
      affectedAssetIds: [],
    });
  });

  it("holds the existing active-result and rateability coverage floors", () => {
    const result = assessV9Publication({
      inputHealth: currentInputHealth(),
      candidate: candidate(),
      acceptedPublication: acceptedPublication(),
      coverageFloors: [
        {
          id: "active-result-count",
          status: "fail",
          observed: 0,
          required: "= 1",
          detail: "missing result",
        },
        {
          id: "minimum-rateable-assets",
          status: "fail",
          observed: 0,
          required: ">= 1",
          detail: "below floor",
        },
      ],
    });
    expect(result).toMatchObject({
      decision: "hold",
      reasons: [
        {
          code: "coverage-floor-failed",
          floorIds: [
            "active-result-count",
            "minimum-rateable-assets",
          ],
        },
      ],
    });
  });


  it("counts direct quarantines without relying on a previous scoring identity", () => {
    const cards = Array.from({ length: 10 }, (_, index) =>
      index === 0
        ? producerFailedCard({
            id: `asset-${index}`,
            score: null,
            grade: "NR",
          })
        : makeWorkerV9Card({
            id: `asset-${index}`,
            score: 80,
            grade: "A-",
          }),
    );
    const accepted = candidate(
      cards.map((card) =>
        makeWorkerV9Card({
          id: card.id,
          score: 80,
          grade: "A-",
        }),
      ),
    );
    accepted.evaluationBuildDigest = digest("9");

    expect(
      assessV9Publication({
        inputHealth: currentInputHealth(),
        candidate: candidate(cards),
        acceptedPublication: null,
        coverageFloors: [],
        quarantinedAssetIds: ["asset-0"],
      }),
    ).toEqual({
      decision: "publish",
      reasons: [],
      affectedAssetIds: ["asset-0"],
    });

    expect(
      assessV9Publication({
        inputHealth: currentInputHealth(),
        candidate: candidate(
          cards.map((card, index) =>
            index === 1
              ? producerFailedCard({
                  id: card.id,
                  score: null,
                  grade: "NR",
                })
              : card,
          ),
        ),
        acceptedPublication: acceptedPublication(accepted),
        coverageFloors: [],
        quarantinedAssetIds: ["asset-0"],
        quarantineAffectedAssetIds: [
          "asset-0",
          "asset-1",
        ],
      }),
    ).toEqual({
      decision: "hold",
      reasons: ["asset-0", "asset-1"].map(assetId => ({
        code: "producer-failed-pipeline-gap", assetId, source: "reason",
        reasonCode: "missing-pillar-evidence", path: "asset-compilation", effect: "pipeline-gap",
      })),
      affectedAssetIds: ["asset-0", "asset-1"],
    });
  });

  it("counts downstream quarantine impact before capping the incident hold reasons", () => {
    const ids = Array.from({ length: 396 }, (_, index) => `asset-${String(index).padStart(3, "0")}`);
    const directIds = ids.slice(0, 39);
    const affectedIds = ids.slice(0, 59);
    const publication = candidate(ids.map((id, index) => index < 59
      ? producerFailedCard({ id, score: null, grade: null })
      : makeWorkerV9Card({ id, score: 80, grade: "A-" })));
    const input = {
      inputHealth: currentInputHealth(),
      candidate: publication,
      acceptedPublication: null,
      coverageFloors: [
        { id: "active-result-count", status: "pass" as const, observed: 396, required: "= 396", detail: "complete census" },
        { id: "minimum-rateable-assets", status: "pass" as const, observed: 337, required: ">= 271", detail: "rateability floor met" },
      ],
      quarantinedAssetIds: directIds,
    };

    // The direct failures alone fit within the 10% allowance.
    expect(assessV9Publication(input)).toEqual({
      decision: "publish",
      reasons: [],
      affectedAssetIds: directIds,
    });
    // Their dependent closure does not, even though both coverage floors pass.
    const assessment = assessV9Publication({
      ...input,
      quarantineAffectedAssetIds: affectedIds,
    });
    expect(assessment.decision).toBe("hold");
    expect(assessment.reasons).toEqual(affectedIds.slice(0, 24).map(assetId => ({
      code: "producer-failed-pipeline-gap", assetId, source: "reason",
      reasonCode: "missing-pillar-evidence", path: "asset-compilation", effect: "pipeline-gap",
    })));
    expect(assessment.affectedAssetIds).toEqual(affectedIds);
  });

  it("rejects a direct quarantine that names no candidate asset", () => {
    const input = {
      inputHealth: currentInputHealth(), candidate: candidate(),
      acceptedPublication: null, coverageFloors: [],
    };
    expect(assessV9Publication(input).decision).toBe("publish");
    expect(() => assessV9Publication({
      ...input, quarantinedAssetIds: ["missing-asset"],
    })).toThrow();
  });

  it.each([
    { ratingStatus: "rated", score: 80, grade: "A-" },
    { ratingStatus: "not-rated", score: null, grade: "NR" },
    { ratingStatus: "pipeline-gap", score: 0, grade: null },
    { ratingStatus: "pipeline-gap", score: null, grade: "NR" },
  ] satisfies Array<Partial<SafetyScoreV9CurrentResponse["cards"][number]>>)(
    "rejects a quarantine that is not a null-score/null-grade technical gap: %j", patch => {
      const card = producerFailedCard({ id: "alpha", score: null, grade: null });
      const input = {
        inputHealth: currentInputHealth(), candidate: candidate(card),
        acceptedPublication: null, coverageFloors: [], quarantinedAssetIds: ["alpha"],
      };
      expect(assessV9Publication(input).decision).toBe("hold");
      Object.assign(card, patch);
      expect(() => assessV9Publication(input)).toThrow();
    },
  );

  it.each([
    { affected: ["alpha", "missing-asset"] },
    { affected: [] },
  ])("rejects an incomplete or foreign quarantine-impact census: %j", ({ affected }) => {
    const cards = [
      producerFailedCard({ id: "alpha", score: null, grade: null }),
      ...Array.from({ length: 9 }, (_, index) => makeWorkerV9Card({ id: `healthy-${index}` })),
    ];
    const input = {
      inputHealth: currentInputHealth(), candidate: candidate(cards),
      acceptedPublication: null, coverageFloors: [], quarantinedAssetIds: ["alpha"],
    };
    expect(assessV9Publication(input)).toEqual({
      decision: "publish", reasons: [], affectedAssetIds: ["alpha"],
    });
    expect(() => assessV9Publication({
      ...input, quarantineAffectedAssetIds: affected,
    })).toThrow();
  });

  it("populates, carries across unavailable runs up to 48h, expires, clears, and validates verifiedEmptyExitByAssetId (v10.50)", () => {
    const t0 = 1_700_000_000;
    const verifiedEmptyCard = (id: string) => {
      const card = makeWorkerV9Card({ id, score: 18, grade: "F" });
      card.pillars.exit = {
        ...card.pillars.exit,
        score: 0,
        aggregationDisposition: "included",
        reasons: [{ code: "no-viable-exit-path", message: "No viable exit path", path: "exit:no-viable-exit-path", cause: "D", causeGapRefs: [] }],
      };
      card.breakdowns!.exit = {
        ...card.breakdowns!.exit,
        evaluatedScore: 0,
        publishedScore: 0,
        primaryRoute: null,
        diversification: null,
        alternatives: [],
      };
      return card;
    };
    const unavailableExitCard = (id: string) => {
      const card = makeWorkerV9Card({ id, score: 18, grade: "F" });
      card.pillars.exit = {
        ...card.pillars.exit,
        score: null,
        aggregationDisposition: "unavailable",
        reasons: [{ code: "missing-runtime-route-evidence", message: "No exact DEX route", path: "exit:missing-runtime-route-evidence", cause: "U", causeGapRefs: [] }],
      };
      card.breakdowns!.exit = {
        ...card.breakdowns!.exit,
        evaluatedScore: null,
        publishedScore: null,
        primaryRoute: null,
        diversification: null,
        alternatives: [],
      };
      return card;
    };

    const pub0 = {
      ...candidate([verifiedEmptyCard("alpha"), makeWorkerV9Card({ id: "beta", score: 80, grade: "A-" }), verifiedEmptyCard("gamma")]),
      sourceGenerations: { registry: "registry:test", dex: "dex-liquidity-1700000000" },
      asOfSec: t0,
      publishedAtSec: t0 + 30,
      publicationGenerationId: "report-cards:v9:v1:pub0",
    };
    const baseline0 = AcceptedPublicationBaselineSchema.parse(buildSafetyScoreV9AcceptedPublicationBaseline(pub0));
    expect(Object.keys(baseline0.verifiedEmptyExitByAssetId ?? {})).toEqual(["alpha", "gamma"]);
    expect(baseline0.verifiedEmptyExitByAssetId).toEqual({
      alpha: { verifiedAtSec: t0, dexGenerationId: "dex-liquidity-1700000000", publicationGenerationId: "report-cards:v9:v1:pub0" },
      gamma: { verifiedAtSec: t0, dexGenerationId: "dex-liquidity-1700000000", publicationGenerationId: "report-cards:v9:v1:pub0" },
    });

    // Intermediate unavailable run within 48h preserves original verifiedAtSec; positive route on gamma clears gamma immediately.
    const pub1 = {
      ...candidate([unavailableExitCard("alpha"), makeWorkerV9Card({ id: "beta", score: 80, grade: "A-" }), makeWorkerV9Card({ id: "gamma", score: 75, grade: "B+" })]),
      sourceGenerations: { registry: "registry:test", dex: "dex-liquidity-1700003600" },
      asOfSec: t0 + 3_600,
      publishedAtSec: t0 + 3_630,
      publicationGenerationId: "report-cards:v9:v1:pub1",
    };
    const baseline1 = AcceptedPublicationBaselineSchema.parse(
      buildSafetyScoreV9AcceptedPublicationBaseline(pub1, {}, {
        priorVerifiedEmptyExitByAssetId: baseline0.verifiedEmptyExitByAssetId,
        verifiedEmptyCarryMaxAgeSec: 172_800,
      }),
    );
    expect(baseline1.verifiedEmptyExitByAssetId).toEqual({
      alpha: { verifiedAtSec: t0, dexGenerationId: "dex-liquidity-1700000000", publicationGenerationId: "report-cards:v9:v1:pub0" },
    });
    // An included alternative is a positive route even without a primary, so nothing is carried.
    const alternativeCard = unavailableExitCard("alpha");
    alternativeCard.breakdowns!.exit.alternatives = [{
      key: "dex:alt", routeId: "alt", lane: "dex", label: "Backup", routeFamily: "dex-amm", score: 40, included: true, exclusionReason: null,
    }] as never;
    expect(buildSafetyScoreV9AcceptedPublicationBaseline({ ...pub1, cards: [alternativeCard] }, {}, {
      priorVerifiedEmptyExitByAssetId: baseline0.verifiedEmptyExitByAssetId,
    }).verifiedEmptyExitByAssetId).toBeUndefined();

    // Past 48h window, carried witness expires.
    const pubExpired = {
      ...candidate([unavailableExitCard("alpha")]),
      sourceGenerations: { registry: "registry:test", dex: "dex-liquidity-1700172801" },
      asOfSec: t0 + 172_801,
      publishedAtSec: t0 + 172_831,
      publicationGenerationId: "report-cards:v9:v1:pubExpired",
    };
    const baselineExpired = AcceptedPublicationBaselineSchema.parse(
      buildSafetyScoreV9AcceptedPublicationBaseline(pubExpired, {}, {
        priorVerifiedEmptyExitByAssetId: baseline1.verifiedEmptyExitByAssetId,
        verifiedEmptyCarryMaxAgeSec: 172_800,
      }),
    );
    expect(baselineExpired.verifiedEmptyExitByAssetId).toBeUndefined();

    // Schema rejects unsorted keys, unknown asset IDs, and future verifiedAtSec.
    expect(AcceptedPublicationBaselineSchema.safeParse({
      ...baseline0,
      verifiedEmptyExitByAssetId: {
        gamma: baseline0.verifiedEmptyExitByAssetId!.gamma,
        alpha: baseline0.verifiedEmptyExitByAssetId!.alpha,
      },
    }).success).toBe(false);
    expect(AcceptedPublicationBaselineSchema.safeParse({
      ...baseline0,
      verifiedEmptyExitByAssetId: {
        unknown: baseline0.verifiedEmptyExitByAssetId!.alpha,
      },
    }).success).toBe(false);
    expect(AcceptedPublicationBaselineSchema.safeParse({
      ...baseline0,
      verifiedEmptyExitByAssetId: {
        alpha: { ...baseline0.verifiedEmptyExitByAssetId!.alpha, verifiedAtSec: baseline0.publishedAtSec + 1 },
      },
    }).success).toBe(false);
  });

  it("handles ungraded tokenized funds in exit expiry, cardDeteriorated exemption, and verified-empty Exit carry", () => {
    const { fixedInput, observation, card, publication, clockSec } = measuredHistoryFixture();
    publication.sourceGenerations.dex = fixedInput.dexGenerationId;
    const baseline = buildSafetyScoreV9AcceptedPublicationBaseline(publication);
    fixedInput.clockSec = clockSec + 10_801;
    fixedInput.dexGenerationId = "dex-liquidity-next";
    const fundNrReason = {
      code: "tokenized-fund-not-graded" as const,
      message: "Tokenized fund shares are tracked without a Safety Score grade.",
      field: null,
      origin: "asset" as const,
    };
    const ungradedFund = {
      ...card,
      ratingStatus: "not-rated" as const,
      score: null,
      grade: "NR" as const,
      breakdowns: null,
      nrReasons: [fundNrReason],
    };
    // T5: rated -> tokenized-fund-not-graded transition after route reselection is not deterioration.
    publication.cards[0] = ungradedFund;
    expect(expiredMeasuredExitAssetIds(fixedInput, publication, baseline)).toEqual([]);
    // Ordinary NR still counts as deterioration and catches the expired former route.
    publication.cards[0] = { ...card, ratingStatus: "not-rated", score: null, grade: "NR", breakdowns: null, nrReasons: [] };
    expect(expiredMeasuredExitAssetIds(fixedInput, publication, baseline)).toEqual(["alpha"]);
    // An ungraded tokenized fund whose internal Exit still selects the expired DEX route IS caught.
    publication.cards[0] = ungradedFund;
    const currentRouteKey = canonicalV9RouteKey("dex", fixedInput.dexGenerationId, observation.routeId);
    const internalRoutes = { alpha: { primaryRouteKey: currentRouteKey, diversificationRouteKey: null, diversificationBonus: 0 } };
    const resolved = resolveMeasuredExitExpiry(projectExpiredMeasuredExitRoutes(fixedInput), publication, baseline, internalRoutes);
    expect(resolved.assetIds).toEqual(["alpha"]);
    expect(resolved.witnessesByAssetId.alpha).toEqual([{
      routeId: observation.routeId, dexGenerationId: fixedInput.dexGenerationId,
      observationWindowEndedAt: clockSec, freshnessMaxSec: 10_800,
    }]);
    // Verified-empty Exit witnesses record, carry, and clear for ungraded tokenized funds via internalExitStateByAssetId.
    const t0 = 1_700_000_000;
    const fundPub0 = {
      ...candidate([ungradedFund]),
      sourceGenerations: { registry: "registry:test", dex: "dex-liquidity-1700000000" },
      asOfSec: t0, publishedAtSec: t0 + 30, publicationGenerationId: "report-cards:v9:v1:fund0",
    };
    const fundBase0 = AcceptedPublicationBaselineSchema.parse(
      buildSafetyScoreV9AcceptedPublicationBaseline(fundPub0, {}, { internalExitStateByAssetId: { alpha: "verified-empty" } }),
    );
    expect(fundBase0.verifiedEmptyExitByAssetId).toEqual({
      alpha: { verifiedAtSec: t0, dexGenerationId: "dex-liquidity-1700000000", publicationGenerationId: "report-cards:v9:v1:fund0" },
    });
    const fundPub1 = { ...fundPub0, asOfSec: t0 + 3_600, publishedAtSec: t0 + 3_630, publicationGenerationId: "report-cards:v9:v1:fund1" };
    const fundBaseCarry = AcceptedPublicationBaselineSchema.parse(
      buildSafetyScoreV9AcceptedPublicationBaseline(fundPub1, {}, {
        priorVerifiedEmptyExitByAssetId: fundBase0.verifiedEmptyExitByAssetId,
        verifiedEmptyCarryMaxAgeSec: 172_800,
      }),
    );
    expect(fundBaseCarry.verifiedEmptyExitByAssetId).toEqual(fundBase0.verifiedEmptyExitByAssetId);
    const fundBaseClear = AcceptedPublicationBaselineSchema.parse(
      buildSafetyScoreV9AcceptedPublicationBaseline(fundPub1, {}, {
        priorVerifiedEmptyExitByAssetId: fundBase0.verifiedEmptyExitByAssetId,
        verifiedEmptyCarryMaxAgeSec: 172_800,
        internalExitStateByAssetId: { alpha: "positive-route" },
      }),
    );
    expect(fundBaseClear.verifiedEmptyExitByAssetId).toBeUndefined();
  });

});

const CURRENT_CLOCK_SEC = v9TestClockSec();
const FAR_FUTURE_CLOCK_SEC = 2_000_000_000;

function createUsdcFixedInput(clockSec: number, activeAssetIds = ["usdc-circle"]) {
  const observedAtSec = clockSec - 100;
  const partitioned = activeAssetIds.filter((id) => Object.hasOwn(ECONOMIC_PARTITION_V1.inventoryByAsset, id));
  const fixedInput = createReportCardsFixedInput({
    captureKind: "exact-publication-inputs",
    activeAssetIds,
    capturedAt: new Date(clockSec * 1_000).toISOString(),
    sourceGeneration: `report-cards:fixture:${clockSec}`,
    dexGenerationId: `dex-liquidity-${observedAtSec}`,
    redemptionGenerationId: "redemption-backstops-unavailable",
    registryRevision: "registry:score-trace-reconciliation-fixture",
    methodologyVersion: SAFETY_SCORE_METHODOLOGY_VERSION,
    clockSec,
    updatedAt: clockSec,
    liquidityStale: false,
    redemptionStale: true,
    inputFreshness: {
      dexLiquidity: { updatedAt: observedAtSec, ageSeconds: 100, stale: false },
      redemptionBackstops: { updatedAt: null, ageSeconds: null, stale: true },
    },
    pegDataById: {},
    activeDepegPeakBpsById: {},
    dexLiqMap: Object.fromEntries(activeAssetIds.map((assetId) => [assetId, {
        liquidityScore: 90,
        concentrationHhi: 0.5,
        poolCount: 1,
        chainCount: 1,
        coverageClass: "primary",
        coverageConfidence: 1,
        liquidityEvidenceClass: "measured",
        hasMeasuredLiquidityEvidence: true,
        effectiveTvlUsd: 1_000_000,
        balanceMeasuredTvlUsd: 1_000_000,
        organicMeasuredTvlUsd: 1_000_000,
        methodologyVersion: "dex:fixture-v1",
        updatedAt: observedAtSec,
    }])),
    redemptionBackstopMap: {},
    bluechipMap: {},
    resolvedBlacklistStatuses: Object.fromEntries(activeAssetIds.map((assetId) => [assetId, false])),
    liveReserveMap: {},
    liveReserveProvenanceMap: {},
    aggregateCirculatingById: Object.fromEntries(partitioned.map((id) =>
      [id, { circulating: { peggedUSD: 10_000_000 }, observedAtSec: clockSec }])),
    chainCirculatingById: Object.fromEntries(activeAssetIds.map((assetId) => {
      const chains = partitioned.includes(assetId)
        ? TRACKED_META_BY_ID.get(assetId)?.bridgeRouteRisk?.routes?.map((route) => route.destinationChain) ?? []
        : ["ethereum"];
      const current = 10_000_000 / chains.length;
      return [assetId, Object.fromEntries(chains.map((chain) => [chain, {
        current, circulatingPrevDay: current, circulatingPrevWeek: current, circulatingPrevMonth: current,
      }]))];
    })),
    dexDeploymentSupplyCoverageById: {},
    collateralDriftCoins: [],
    liveToFallbackCoins: [],
  });
  return fixedInput;
}

function buildUsdcCandidate(clockSec: number) {
  return buildSafetyScoreV9Candidate({
    fixedInput: createUsdcFixedInput(clockSec),
    publishedAtSec: clockSec + 10,
  });
}

function expectReasonAttributionReconciliation(
  card: ReturnType<typeof buildUsdcCandidate>["candidate"]["cards"][number],
): void {
  for (const item of card.scoreTrace.boundedUncertaintyAttribution.items) {
    if (item.source !== "reason") continue;
    const summary = card.scoreTrace.evidenceResponsibility.summaries.find(
      (candidate) => candidate.responsibility === item.responsibility,
    );
    expect(summary, `${item.code}:${item.responsibility}`).toMatchObject({
      responsibility: item.responsibility,
    });
    expect(summary!.factCount, `${item.code}:${item.responsibility}`).toBeGreaterThan(0);
    expect(summary!.reasonCodes, `${item.code}:${item.responsibility}`).toContain(item.code);
  }
}

describe("Safety Score V9 score-trace reconciliation", { timeout: 30_000 }, () => {
  it("reconciles aged bounded mechanism attribution to an owned unresolved fact", () => {
    const pipeline = buildUsdcCandidate(FAR_FUTURE_CLOCK_SEC);
    const card = pipeline.candidate.cards[0]!;

    expect(card.scoreTrace.boundedUncertaintyAttribution.items).toContainEqual(
      expect.objectContaining({
        source: "reason",
        code: "bounded-mechanism-review",
      }),
    );
    const facts = [...iterateEvidenceResponsibilityFacts(card.scoreTrace.evidenceResponsibility)]
      .map(([reasonCode, , sourceGapRef, responsibility, , cause]) => ({
        reasonCode, responsibility, cause,
        sourceGapId: sourceGapRef === null ? null : resolveCauseGapId(pipeline.candidate, card, sourceGapRef),
      }));
    for (const item of card.scoreTrace.boundedUncertaintyAttribution.items) {
      if (item.source !== "reason") continue;
      for (const ref of item.causeGapRefs) {
        expect(facts).toContainEqual({
          reasonCode: item.code, responsibility: item.responsibility, cause: item.cause,
          sourceGapId: resolveCauseGapId(pipeline.candidate, card, ref),
        });
      }
    }
    expectReasonAttributionReconciliation(card);
  });

  it("leaves the current-clock USDC trace free of aged mechanism-review gaps", () => {
    const pipeline = buildUsdcCandidate(CURRENT_CLOCK_SEC);
    const card = pipeline.candidate.cards[0]!;

    // The complete August 31 examination restores a period-matched fallback
    // with one conservative aggregate bank exposure, so no live producer is
    // needed to admit the reviewed composition.
    expect(card.ratingStatus).toBe("rated");
    expect(card.nrReasons).toEqual([]);

    expect(card.scoreTrace.boundedUncertaintyAttribution.items).not.toContainEqual(
      expect.objectContaining({ code: "bounded-mechanism-review" }),
    );
    expect([...iterateEvidenceResponsibilityFacts(card.scoreTrace.evidenceResponsibility)]
      .some(([code]) => code === "bounded-mechanism-review")).toBe(false);
    expectReasonAttributionReconciliation(card);
  });

  it("binds oracle applicability aliases to existing scoped witnesses without a new gap", () => {
    // UMINT's exact native NAV path now has a reviewed applicability scope; the
    // remaining unresolved profiles must still reuse their existing witnesses.
    const assetIds = ["earnusd-lido", "fiusd-sygnum", "xgld-unitas"];
    const pipeline = buildSafetyScoreV9Candidate({
      fixedInput: createUsdcFixedInput(CURRENT_CLOCK_SEC, assetIds),
      publishedAtSec: CURRENT_CLOCK_SEC + 10,
      registry: { metaById: TRACKED_META_BY_ID },
    });
    for (const assetId of assetIds) {
      const asset = pipeline.compiledFacts.assets.find((entry) => entry.assetId === assetId)!;
      const evaluated = pipeline.evaluatedSet.assets.find((entry) => entry.assetId === assetId)!;
      const gapId = asset.economicControlReview.oracle.status.applicability.gapId!;
      expect(gapId).toBe(`${assetId}:gap:economic-control:oracle`);
      const reason = evaluated.scoreInput.pillars.control.reasons.find(
        (entry) => entry.code === "unresolved-oracle-branch-applicability",
      )!;
      expect(reason.sourceGapId).toBe(gapId);
      expect(reason.causeGapIds).toEqual([gapId]);
      expect(reason.cause).toBe(asset.gaps.find((gap) => gap.gapId === gapId)!.causeProof.cause);
      const card = pipeline.candidate.cards.find((entry) => entry.id === assetId)!;
      const facts = [...iterateEvidenceResponsibilityFacts(card.scoreTrace.evidenceResponsibility)];
      expect(facts.some(([, , ref, , , , refs]) =>
        (ref === null ? refs : [ref]).some((source) =>
          resolveCauseGapId(pipeline.candidate, card, source) === gapId))).toBe(true);
      expectReasonAttributionReconciliation(card);
    }
  });

  it("admits UMINT's reviewed NAV applicability without resolving its undisclosed oracle profile", () => {
    const assetId = "umint-ubs";
    const pipeline = buildSafetyScoreV9Candidate({
      fixedInput: createUsdcFixedInput(CURRENT_CLOCK_SEC, [assetId]),
      publishedAtSec: CURRENT_CLOCK_SEC + 10,
      registry: { metaById: TRACKED_META_BY_ID },
    });
    const asset = pipeline.compiledFacts.assets.find((entry) => entry.assetId === assetId)!;
    const oracle = asset.economicControlReview.oracle;
    const gapId = `${assetId}:gap:economic-control:oracle`;
    // Daily native-class NAV establishes applicability, not the private
    // valuation controller, fallback or methodology retained as researched C.
    expect(oracle.paths).toEqual([
      expect.objectContaining({
        id: "ethereum:0xc06036793272219179f846ef6bfc3b16e820df0b",
        observationState: "known",
        applicability: expect.objectContaining({ state: "required", gapId: null }),
      }),
    ]);
    expect(oracle.status).toMatchObject({
      observationState: "bounded-unknown",
      applicability: { state: "required", gapId: null },
      gapIds: [gapId],
    });
    expect(asset.gaps.find((gap) => gap.gapId === gapId)!.causeProof).toMatchObject({
      cause: "C", assertion: "researched-nondisclosure",
    });
    const evaluated = pipeline.evaluatedSet.assets.find((entry) => entry.assetId === assetId)!;
    const reasons = evaluated.scoreInput.pillars.control.reasons;
    expect(reasons.some((reason) => reason.code === "unresolved-oracle-branch-applicability")).toBe(false);
    expect(reasons.find((reason) => reason.code === "incomplete-oracle-liquidation-branch")).toMatchObject({
      sourceGapId: gapId, causeGapIds: [gapId], cause: "C",
    });
    const card = pipeline.candidate.cards.find((entry) => entry.id === assetId)!;
    const facts = [...iterateEvidenceResponsibilityFacts(card.scoreTrace.evidenceResponsibility)];
    expect(facts.some(([, , ref, , , , refs]) =>
      (ref === null ? refs : [ref]).some((source) =>
        resolveCauseGapId(pipeline.candidate, card, source) === gapId))).toBe(true);
    expectReasonAttributionReconciliation(card);
  });

  it("attributes deployment bridge materiality to factor gaps before aggregate review gaps", () => {
    const assetId = "acred-apollo-securitize";
    const pipeline = buildSafetyScoreV9Candidate({
      fixedInput: createUsdcFixedInput(CURRENT_CLOCK_SEC, [assetId]),
      publishedAtSec: CURRENT_CLOCK_SEC + 10,
      registry: { metaById: TRACKED_META_BY_ID },
    });
    const compiled = structuredClone(pipeline.compiledFacts);
    const asset = compiled.assets[0]!;
    asset.economicControlReview.bridge.status.observationState = "bounded-unknown";
    asset.economicControlReview.bridge.status.applicability.state = "unresolved";
    const broadGap = createV9FactGapV3({
      gapId: `${assetId}:gap:projection-fixture-bridge-review`,
      reasonCode: "runtime-bridge-materiality-unavailable",
      ownerDomain: "control", policyRuleId: "v9.control.bridge-review",
      observationState: "bounded-unknown", responsibility: "unresearched",
      path: { kind: "local-component", componentKey: "economic-control:bridge" },
      message: "Aggregate bridge materiality remains unresolved.",
    });
    asset.gaps.push(broadGap);
    asset.gaps.sort((left, right) => left.gapId < right.gapId ? -1 : left.gapId > right.gapId ? 1 : 0);
    asset.economicControlReview.bridge.status.gapIds = [broadGap.gapId];
    asset.economicControlReview.bridge.status.applicability.gapId = broadGap.gapId;
    asset.economicControlReview.bridge.status.applicability.rationale = "The deployment supply share is unresolved.";
    const digested = { ...compiled, v9FactSetDigest: computeV9FactSetDigest(compiled) };
    const materialityGapIds = asset.controls
      .filter((control) => control.controlKind === "bridge" && control.scope === "deployment")
      .flatMap((control) => control.factorStatuses?.materialSupplyShare?.gapIds ?? []);
    expect(materialityGapIds.length).toBeGreaterThan(0);
    const reasons = evaluateV9FactSet(digested, V9_CANDIDATE_POLICY_V1).assets[0]!.scoreInput.pillars.control.reasons
      .filter((reason) => reason.code === "runtime-bridge-materiality-unavailable");
    expect(reasons.length).toBeGreaterThan(0);
    for (const reason of reasons) {
      expect(materialityGapIds).toContain(reason.sourceGapId);
      expect(reason.causeGapIds).toEqual([reason.sourceGapId]);
      expect(reason.cause).toBe("U");
    }
    expectReasonAttributionReconciliation(pipeline.candidate.cards[0]!);
  });
});
