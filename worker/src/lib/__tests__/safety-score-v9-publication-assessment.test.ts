import { describe, expect, it, vi } from "vitest";
import { makeNoopD1 } from "../../test-helpers/noop-d1";
import {
  logPublicationGenerationDeltas, persistAlertEnvelopeBestEffort, persistFailedPublicationAttemptBestEffort, summarizeHoldReasons,
} from "../safety-score-v9/publication-lifecycle-helpers";
import type { SafetyScoreV9CurrentResponse } from "@shared/types/safety-score-v9-public";
import { makeWorkerV9Card } from "../../test-helpers/report-cards-v9";
import {
  assessV9Publication,
  buildSafetyScoreV9AcceptedPublicationBaseline as buildBaseline,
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
import { buildSafetyScoreV9Candidate, extractV9WeakExitState } from "../safety-score-v9/candidate";
import { fixtureChainSupply } from "./fixtures/safety-score-v9-full-registry-input";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";

const digest = (character: string) => character.repeat(64);

function candidate(cards: SafetyScoreV9CurrentResponse["cards"][number] | SafetyScoreV9CurrentResponse["cards"] = makeWorkerV9Card({ id: "alpha", score: 80, grade: "A-" })): SafetyScoreV9CurrentResponse {
  const cardList = Array.isArray(cards) ? cards : [cards];
  const notRatedIds = cardList.filter((c) => c.grade === "NR").map((c) => c.id);
  const pipelineGapIds = cardList.filter((c) => c.ratingStatus === "pipeline-gap").map((c) => c.id);
  return {
    model: "v9-critical-path", schemaVersion: 8, lifecycle: "active", candidateId: "v9-rc-1", policyVersion: "9.0",
    openEvidence: {
      semantics: "open-question-v1", totals: { questions: 0, open: 0, issuer: 0, documentation: 0, obligations: 0 },
      owners: [], reasons: [], documentation: { questions: 0, datums: 0, facts: 0, reasons: [] },
      issuer: { questions: 0, assets: 0, oldestReviewedAtSec: null, newestReviewedAtSec: null }, byCard: [],
    },
    publicationGenerationId: "report-cards:v9:v1:test", baseInputGenerationId: `report-cards-input:v1:${digest("a")}`,
    factSetDigest: digest("b"), resultDigest: digest("c"), policy: { id: "safety-score-v9", semanticDigest: digest("d") },
    evaluationBuildDigest: digest("e"), sourceGenerations: { registry: "registry:test" }, asOfSec: 1_700_000_000, publishedAtSec: 1_700_000_030,
    completeness: { expectedCount: cardList.length, ratedCount: cardList.length - notRatedIds.length - pipelineGapIds.length, notRatedCount: notRatedIds.length, notRatedIds, pipelineGapCount: pipelineGapIds.length, pipelineGapIds },
    cards: cardList, foreignCauseGaps: [],
  };
}
const acceptedPublication = (value = candidate()) => buildBaseline(value);
const currentInputHealth = (): V9PublicationInputHealth => ({
  dex: { state: "current", generationId: "dex-liquidity-1700000000", updatedAtSec: 1_700_000_000 },
  redemption: { state: "current", generationId: "redemption:test", updatedAtSec: 1_700_000_000 },
  liveReserves: { state: "available", coverageRatio: 1 },
});
const producerFailedCard = (id = "alpha") => makeWorkerV9Card({ id, score: null, grade: null, ratingStatus: "pipeline-gap" });

describe("Safety Score V9 publication assessment", () => {
  it.each([
    ["info", 1_000_000, 500_001], ["warn", 1_000_000, 500_000], ["info", 99_999, 1],
  ] as const)("logs %s when primary route capacity moves from %s to %s USD", (level, acceptedCapacityUsd, candidateCapacityUsd) => {
    const card = makeWorkerV9Card();
    Object.assign(card.breakdowns!.exit.primaryRoute!, { capacity: { executableUsd: candidateCapacityUsd } });
    const pub = candidate(card), prior = buildBaseline(pub);
    prior.cards[0]!.primaryRouteCapacityUsd = acceptedCapacityUsd;
    const log = vi.spyOn(console, level).mockImplementation(() => {});
    try {
      logPublicationGenerationDeltas(pub, prior);
      expect(JSON.parse(log.mock.calls[0]![0]).metadata).toMatchObject({ capacityChangesCount: 1, primaryRouteChurnCount: 0,
        capacityChanges: [{ assetId: card.id, acceptedCapacityUsd, candidateCapacityUsd, deltaUsd: candidateCapacityUsd - acceptedCapacityUsd }] });
    } finally { log.mockRestore(); }
  });

  it("preserves the hold summary and reports lost diagnostic writes without throwing", async () => {
    expect(summarizeHoldReasons([{ code: "dex-stale" }, { code: "assessment-failed", detail: "boom" }])).toBe("dex-stale,assessment-failed:boom");
    const db = makeNoopD1({ prepare() { throw new Error("offline"); } });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const pub = candidate(), attemptedAtSec = pub.publishedAtSec;
      await persistAlertEnvelopeBestEffort(db, pub, attemptedAtSec);
      await persistFailedPublicationAttemptBestEffort({ db, attemptedAtSec, failure: { stage: "publication-write", code: "failed", message: "write failed" } });
      expect(warn.mock.calls.map(([line]) => JSON.parse(line))).toMatchObject([
        { event: "safety_score_v9_alert_source_envelope_persist_failed", metadata: { error: "Error: offline" } },
        { event: "safety_score_v9_failed_attempt_persist_failed", metadata: { attemptedAtSec, stage: "publication-write", message: "offline" } },
      ]);
    } finally { warn.mockRestore(); }
  });

  function measuredHistoryFixture() {
    const clockSec = 1_700_000_000, fixedInput = makeV9FixedInput({ assetId: "alpha", clockSec });
    const observation = fixedInput.dexLiqMap.alpha!.exitRouteObservations![0]!;
    Object.assign(observation, {
      evidenceKind: "measured-executable-depth", confidence: "high",
      observationHistory: {
        completeProducerCycleCount: 2, successfulObservationCount: 2, consecutiveSuccessCount: 2,
        observationWindowStartedAt: clockSec - 1_800, observationWindowEndedAt: clockSec, latestOperationalFailureAt: null,
        conservativeStatistic: "pointwise-minimum", conservativeCapacityCurve: observation.capacityCurve!,
      },
    });
    const card = makeWorkerV9Card({ id: "alpha", score: 81, grade: "A-" });
    card.breakdowns!.exit.primaryRoute!.key = canonicalV9RouteKey("dex", fixedInput.dexGenerationId, observation.routeId);
    const publication = candidate([card, ...Array.from({ length: 19 }, (_, i) => makeWorkerV9Card({ id: `other-${i}` }))]);
    return { fixedInput, observation, card, publication, clockSec };
  }

  it("detects an expired mature quote window until refreshed evidence enters the exact input", () => {
    const { fixedInput, observation, publication, clockSec } = measuredHistoryFixture();
    const detect = () => expiredMeasuredExitAssetIds(fixedInput, publication);
    fixedInput.clockSec = clockSec + 10_800;
    expect(buildSafetyScoreV9RouteReviews(fixedInput, "alpha")[0]!.modelConfidence).toBe("high");
    expect(detect()).toEqual([]);
    fixedInput.clockSec++;
    expect(buildSafetyScoreV9RouteReviews(fixedInput, "alpha")[0]!.modelConfidence).toBe("medium");
    expect(detect()).toEqual(["alpha"]);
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
    expect(() => assessV9Publication({ ...input, candidate: publication })).toThrow("alpha is not quarantined");
    const quarantined = candidate([producerFailedCard(), ...publication.cards.slice(1)]);
    expect(assessV9Publication({ ...input, candidate: quarantined, quarantinedAssetIds: ["alpha"], quarantineAffectedAssetIds: ["alpha"] })).toEqual({ decision: "publish", reasons: [], affectedAssetIds: ["alpha"] });
    expect(assessV9Publication({ ...input, candidate: quarantined, quarantinedAssetIds: ["alpha"], quarantineAffectedAssetIds: ["alpha", "other-0", "other-1"] })).toMatchObject({ decision: "hold", reasons: [{ code: "producer-failed-pipeline-gap" }, {}, {}] });
  });

  it("retains witnesses on stubs until fresh same-route evidence, and never on absent rows (10.35)", () => {
    const { fixedInput, observation, card, publication, clockSec } = measuredHistoryFixture();
    publication.sourceGenerations.dex = fixedInput.dexGenerationId;
    fixedInput.clockSec = clockSec + 10_801;
    const first = resolveMeasuredExitExpiry(projectExpiredMeasuredExitRoutes(fixedInput), publication, null);
    const witness = { routeId: observation.routeId, dexGenerationId: fixedInput.dexGenerationId, observationWindowEndedAt: clockSec, freshnessMaxSec: 10_800 };
    expect(first).toEqual({ assetIds: ["alpha"], witnessesByAssetId: { alpha: [witness] } });
    const stubbed = candidate([producerFailedCard(), ...publication.cards.slice(1)]);
    const baseline = buildBaseline(stubbed, first.witnessesByAssetId);

    // Next cycle: the card names an alternate route. The stub carries no route identity; the witness does.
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
    const stubbed = candidate([producerFailedCard(), makeWorkerV9Card({ id: "beta" })]);
    const witness = { routeId: "route", dexGenerationId: "dex-liquidity-1", observationWindowEndedAt: clockSec, freshnessMaxSec: 10_800 };
    const parse = (value: unknown) => AcceptedPublicationBaselineSchema.safeParse(value).success;
    expect(parse(buildBaseline(stubbed, { alpha: [witness] }))).toBe(true);
    // Absent witnesses keep the pre-10.35 baseline bytes.
    expect(buildBaseline(stubbed)).not.toHaveProperty("dexExpiryByAssetId");
    expect(parse(buildBaseline(publication, { alpha: [witness] }))).toBe(false);
    expect(parse(buildBaseline(stubbed, { missing: [witness] }))).toBe(false);
    expect(parse(buildBaseline(stubbed, { alpha: [{ ...witness, observationWindowEndedAt: stubbed.publishedAtSec + 1 }] }))).toBe(false);
    expect(parse(buildBaseline(stubbed, { alpha: [witness, witness] }))).toBe(false);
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
      card.breakdowns!.exit.diversification = { routeKey: card.breakdowns!.exit.primaryRoute!.key, routeLabel: "Backup", bonus: 2 };
      card.breakdowns!.exit.primaryRoute!.key = "redemption:current:issuer";
    }
    const baseline = buildBaseline(publication);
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
    const baseline = buildBaseline(publication);
    fixedInput.clockSec = clockSec + 10_801;
    fixedInput.dexGenerationId = "dex-liquidity-next";
    publication.cards[0] = producerFailedCard();
    const expired = expiredMeasuredExitAssetIds(fixedInput, publication, baseline);
    expect(expired).toEqual(["alpha"]);
    expect(assessV9Publication({
      inputHealth: currentInputHealth(), candidate: publication,
      acceptedPublication: baseline, coverageFloors: [], expiredMeasuredExitAssetIds: expired,
      quarantinedAssetIds: ["alpha"],
    })).toEqual({ decision: "publish", reasons: [], affectedAssetIds: ["alpha"] });
  });

  it("rejects expired measured-route witnesses and direct quarantines outside the candidate census", () => {
    const input = plainInput();
    expect(assessV9Publication(input).decision).toBe("publish");
    expect(() => assessV9Publication({ ...input, quarantinedAssetIds: ["missing-asset"] })).toThrow();
    expect(() => assessV9Publication({ ...input, expiredMeasuredExitAssetIds: ["missing-asset"] })).toThrow();
  });

  it("deduplicates stale DEX health and expired-route holds without dropping affected assets", () => {
    const { fixedInput, publication } = measuredHistoryFixture();
    fixedInput.clockSec += 10_801;
    const health = currentInputHealth();
    health.dex.state = "stale";
    publication.cards[0] = producerFailedCard();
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
    const { fixedInput, observation, publication, card } = measuredHistoryFixture(), baseline = buildBaseline(publication);
    Object.assign(observation.observationHistory!, { successfulObservationCount: 0, consecutiveSuccessCount: 0 });
    Object.assign(observation, { executableUsd: 0, completionRatio: 0 });
    Object.assign(card, { score: 70, grade: "B" });
    expect(assessV9Publication({ inputHealth: currentInputHealth(), candidate: publication, acceptedPublication: baseline, coverageFloors: [], expiredMeasuredExitAssetIds: expiredMeasuredExitAssetIds(fixedInput, publication) }).decision).toBe("publish");
  });

  it.each([
    ["dex-stale", "dex", "stale"], ["dex-unavailable", "dex", "unavailable"],
    ["redemption-stale", "redemption", "stale"], ["redemption-unavailable", "redemption", "unavailable"],
    ["live-reserves-unavailable", "liveReserves", "unavailable"],
  ] as const)("holds a known global input failure: %s", (code, input, state) => {
    const health = currentInputHealth();
    Object.assign(health[input], { state }, input === "liveReserves" ? { coverageRatio: null } : {});
    expect(assessV9Publication({ ...plainInput(), acceptedPublication: acceptedPublication(), inputHealth: health })).toMatchObject({ decision: "hold", reasons: [{ code }] });
  });

  it("holds fulfilled live-reserve coverage below the calibrated 60% floor", () => {
    const assess = (coverageRatio: number) => assessV9Publication({ ...plainInput(), acceptedPublication: acceptedPublication(), inputHealth: { ...currentInputHealth(), liveReserves: { state: "available", coverageRatio } } });
    expect(assess(0.816).decision).toBe("publish");
    expect(assess(0.6).decision).toBe("publish");
    expect(assess(0.599)).toMatchObject({ decision: "hold", reasons: [{ code: "live-reserves-coverage-below-floor" }] });
  });

  it("accepts raw live-reserve coverage above one when admitted rows exceed the current registry denominator", () => {
    expect(V9PublicationInputHealthSchema.parse({ ...currentInputHealth(), liveReserves: { state: "available", coverageRatio: 1.01 } }).liveReserves.coverageRatio).toBe(1.01);
  });

  it("does not hold non-applicable redemption or unrelated cron failures", () => {
    expect(assessV9Publication({ ...plainInput(), acceptedPublication: acceptedPublication(), inputHealth: { ...currentInputHealth(), redemption: { state: "not-applicable", generationId: null, updatedAtSec: null } } })).toEqual({ decision: "publish", reasons: [], affectedAssetIds: [] });
  });

  it("holds the existing active-result and rateability coverage floors", () => {
    expect(assessV9Publication({
      ...plainInput(), acceptedPublication: acceptedPublication(),
      coverageFloors: [
        { id: "active-result-count", status: "fail", observed: 0, required: "= 1", detail: "missing result" },
        { id: "minimum-rateable-assets", status: "fail", observed: 0, required: ">= 1", detail: "below floor" },
      ],
    })).toMatchObject({ decision: "hold", reasons: [{ code: "coverage-floor-failed", floorIds: ["active-result-count", "minimum-rateable-assets"] }] });
  });

  const gapReason = (assetId: string) => ({ code: "producer-failed-pipeline-gap", assetId, source: "reason", reasonCode: "missing-pillar-evidence", path: "asset-compilation", effect: "pipeline-gap" });
  it("counts direct quarantines without relying on a previous scoring identity", () => {
    const healthy = Array.from({ length: 10 }, (_, i) => makeWorkerV9Card({ id: `asset-${i}`, score: 80, grade: "A-" })), accepted = candidate(healthy);
    accepted.evaluationBuildDigest = digest("9");
    const cards = [producerFailedCard("asset-0"), ...healthy.slice(1)];
    expect(assessV9Publication({ ...plainInput(), candidate: candidate(cards), acceptedPublication: null, quarantinedAssetIds: ["asset-0"] })).toEqual({ decision: "publish", reasons: [], affectedAssetIds: ["asset-0"] });
    expect(assessV9Publication({ ...plainInput(), candidate: candidate([cards[0]!, producerFailedCard("asset-1"), ...cards.slice(2)]), acceptedPublication: acceptedPublication(accepted), quarantinedAssetIds: ["asset-0"], quarantineAffectedAssetIds: ["asset-0", "asset-1"] }))
      .toEqual({ decision: "hold", reasons: ["asset-0", "asset-1"].map(gapReason), affectedAssetIds: ["asset-0", "asset-1"] });
  });

  it("counts downstream quarantine impact before capping the incident hold reasons", () => {
    const ids = Array.from({ length: 396 }, (_, i) => `asset-${String(i).padStart(3, "0")}`), directIds = ids.slice(0, 39), affectedIds = ids.slice(0, 59);
    const input = {
      inputHealth: currentInputHealth(), candidate: candidate(ids.map((id, i) => i < 59 ? producerFailedCard(id) : makeWorkerV9Card({ id, score: 80, grade: "A-" }))), acceptedPublication: null,
      coverageFloors: [
        { id: "active-result-count", status: "pass" as const, observed: 396, required: "= 396", detail: "complete census" },
        { id: "minimum-rateable-assets", status: "pass" as const, observed: 337, required: ">= 271", detail: "rateability floor met" },
      ],
      quarantinedAssetIds: directIds,
    };
    expect(assessV9Publication(input)).toEqual({ decision: "publish", reasons: [], affectedAssetIds: directIds });
    const assessment = assessV9Publication({ ...input, quarantineAffectedAssetIds: affectedIds });
    expect(assessment.decision).toBe("hold");
    expect(assessment.reasons).toEqual(affectedIds.slice(0, 24).map(gapReason));
    expect(assessment.affectedAssetIds).toEqual(affectedIds);
  });

  it.each([
    { ratingStatus: "rated", score: 80, grade: "A-" }, { ratingStatus: "not-rated", score: null, grade: "NR" },
    { ratingStatus: "pipeline-gap", score: 0, grade: null }, { ratingStatus: "pipeline-gap", score: null, grade: "NR" },
  ] satisfies Array<Partial<SafetyScoreV9CurrentResponse["cards"][number]>>)(
    "rejects a quarantine that is not a null-score/null-grade technical gap: %j", (patch) => {
      const card = producerFailedCard(), input = { inputHealth: currentInputHealth(), candidate: candidate(card), acceptedPublication: null, coverageFloors: [], quarantinedAssetIds: ["alpha"] };
      expect(assessV9Publication(input).decision).toBe("hold");
      Object.assign(card, patch);
      expect(() => assessV9Publication(input)).toThrow();
    },
  );

  it.each([{ affected: ["alpha", "missing-asset"] }, { affected: [] }])("rejects an incomplete or foreign quarantine-impact census: %j", ({ affected }) => {
    const input = { inputHealth: currentInputHealth(), candidate: candidate([producerFailedCard(), ...Array.from({ length: 9 }, (_, i) => makeWorkerV9Card({ id: `healthy-${i}` }))]), acceptedPublication: null, coverageFloors: [], quarantinedAssetIds: ["alpha"] };
    expect(assessV9Publication(input)).toEqual({ decision: "publish", reasons: [], affectedAssetIds: ["alpha"] });
    expect(() => assessV9Publication({ ...input, quarantineAffectedAssetIds: affected })).toThrow();
  });

  const t0 = 1_700_000_000;
  const publicationAt = (cards: Parameters<typeof candidate>[0], age: number, name: string) => ({
    ...candidate(cards), sourceGenerations: { registry: "registry:test", dex: `dex-liquidity-${t0 + age}` },
    asOfSec: t0 + age, publishedAtSec: t0 + age + 30, publicationGenerationId: `report-cards:v9:v1:${name}`,
  });
  const exitWitnesses = (publication: ReturnType<typeof publicationAt>, prior = {}, options: object = {}) =>
    AcceptedPublicationBaselineSchema.parse(buildBaseline(publication, {}, {
      priorVerifiedEmptyExitByAssetId: prior, verifiedEmptyCarryMaxAgeSec: 172_800, ...options,
    })).verifiedEmptyExitByAssetId;

  it("populates, carries across unavailable runs up to 48h, expires, clears, and validates verifiedEmptyExitByAssetId (v10.50)", () => {
    const exitCard = (id: string, score: 0 | null) => {
      const card = makeWorkerV9Card({ id, score: 18, grade: "F" });
      card.pillars.exit = {
        ...card.pillars.exit, score, aggregationDisposition: score === 0 ? "included" : "unavailable",
        reasons: [score === 0
          ? { code: "no-viable-exit-path", message: "No viable exit path", path: "exit:no-viable-exit-path", cause: "D", causeGapRefs: [] }
          : { code: "missing-runtime-route-evidence", message: "No exact DEX route", path: "exit:missing-runtime-route-evidence", cause: "U", causeGapRefs: [] }],
      };
      card.breakdowns!.exit = {
        ...card.breakdowns!.exit, evaluatedScore: score, publishedScore: score, primaryRoute: null, diversification: null, alternatives: [],
      };
      return card;
    };
    const beta = makeWorkerV9Card({ id: "beta", score: 80, grade: "A-" });

    const baseline0 = AcceptedPublicationBaselineSchema.parse(buildBaseline(
      publicationAt([exitCard("alpha", 0), beta, exitCard("gamma", 0)], 0, "pub0")));
    const witnesses = baseline0.verifiedEmptyExitByAssetId!;
    const alpha = { verifiedAtSec: t0, dexGenerationId: "dex-liquidity-1700000000", publicationGenerationId: "report-cards:v9:v1:pub0" };
    expect(Object.keys(witnesses)).toEqual(["alpha", "gamma"]);
    expect(witnesses).toEqual({ alpha, gamma: alpha });

    expect(AcceptedPublicationBaselineSchema.safeParse({ ...baseline0, cards: [...baseline0.cards].reverse() }).success).toBe(false);
    const compact = exitCard("alpha", null);
    compact.pillars.exit.score = 50;
    const compactPub = publicationAt([{ ...compact, breakdowns: null }], 60, "compact");
    expect(exitWitnesses(compactPub, witnesses)).toEqual({ alpha });
    compact.pillars.exit.reasons = [];
    expect(exitWitnesses(compactPub, witnesses)).toBeUndefined();

    // Intermediate unavailable run within 48h preserves original verifiedAtSec; positive route on gamma clears gamma immediately.
    const pub1 = publicationAt([exitCard("alpha", null), beta, makeWorkerV9Card({ id: "gamma", score: 75, grade: "B+" })], 3_600, "pub1");
    expect(exitWitnesses(pub1, witnesses)).toEqual({ alpha });
    // An included alternative is a positive route even without a primary, so nothing is carried.
    const alternativeCard = exitCard("alpha", null);
    alternativeCard.breakdowns!.exit.alternatives = [{
      key: "dex:alt", routeId: "alt", lane: "dex", label: "Backup", routeFamily: "dex-amm", score: 40, included: true, exclusionReason: null,
    }] as never;
    expect(exitWitnesses(publicationAt([alternativeCard], 3_600, "pub1"), witnesses)).toBeUndefined();

    // Past 48h window, carried witness stays retained with its original clock (D18: expiry transitions to unavailable rather than 50).
    expect(exitWitnesses(publicationAt([exitCard("alpha", null)], 172_801, "pubExpired"), { alpha })).toEqual({ alpha });

    // Complete positive measured Exit < 50 keeps primary route clock (not DEX row updatedAt); partial/U excluded.
    const lowMeasured = makeWorkerV9Card({ id: "delta", score: 42, grade: "D" });
    lowMeasured.pillars.exit = { ...lowMeasured.pillars.exit, score: 37.5, aggregationDisposition: "included" };
    lowMeasured.breakdowns!.exit.primaryRoute!.score = 37.5;
    lowMeasured.breakdowns!.exit.primaryRoute!.capacity = { ...lowMeasured.breakdowns!.exit.primaryRoute!.capacity!, observedAtSec: t0 - 1_800 };
    lowMeasured.breakdowns!.exit.primaryRoute!.components = [{ key: "capacity", label: "Capacity", score: 2, weight: 0.55, weightedContribution: 1.1 }];
    lowMeasured.breakdowns!.exit.limitedEvidenceCauses = [];
    const partialLow = structuredClone(lowMeasured); partialLow.id = "eps"; partialLow.breakdowns!.exit.limitedEvidenceCauses = ["U"];
    const partialComp = structuredClone(lowMeasured); partialComp.id = "zeta"; partialComp.breakdowns!.exit.primaryRoute!.components[0]!.cause = "U";
    expect(exitWitnesses(
      publicationAt([exitCard("alpha", 0), lowMeasured, partialLow, partialComp], 0, "pub0"),
      {},
      { observedAtByAssetId: { alpha: t0 - 60, delta: t0 } },
    )).toEqual({
      alpha: { ...alpha, verifiedAtSec: t0 - 60 },
      delta: { ...alpha, verifiedAtSec: t0 - 1_800, scoreCeiling: 37.5, completeMeasured: true },
    });
    const heldAt = t0 - 12 * 3_600;
    partialLow.breakdowns!.exit.primaryRoute!.capacity!.observedAtSec = heldAt;
    const reading = { score: 37.5, payoutKeys: ["usdc-circle"], sourceGenerationId: "redemption:held" };
    const held = exitWitnesses(publicationAt([lowMeasured, partialLow], 0, "held"), {}, {
      observedAtByAssetId: { eps: t0 },
      weakExitStateByAssetId: { delta: { ...reading, redemptionObservedAtSec: heldAt }, eps: reading },
    });
    expect([held?.delta?.verifiedAtSec, held?.eps?.verifiedAtSec]).toEqual([heldAt, heldAt]);
    const expectedDelta = { verifiedAtSec: t0 - 1_800, dexGenerationId: "dex:weak", publicationGenerationId: "report-cards:v9:v1:pub0", scoreCeiling: 37.5, completeMeasured: true as const, payoutKeys: ["usdc-circle"], chainRows: true as const };
    expect(exitWitnesses(publicationAt([lowMeasured], 0, "pub0"), {}, { observedAtByAssetId: { delta: t0 }, weakExitStateByAssetId: { delta: { score: 37.5, payoutKeys: ["usdc-circle"], sourceGenerationId: "dex:weak", chainRows: true } } })).toEqual({ delta: expectedDelta });
    expect(exitWitnesses(publicationAt([exitCard("delta", null)], 3_600, "pub1"), { delta: { ...expectedDelta, inputMissingAtSec: t0 + 100 } })).toEqual({ delta: expectedDelta });
    expect(exitWitnesses(publicationAt([exitCard("delta", null)], 176_400, "pub49h"), { delta: expectedDelta })).toEqual({ delta: expectedDelta });
    const { completeMeasured: _cm, ...incompleteDelta } = expectedDelta;
    expect(exitWitnesses(publicationAt([exitCard("delta", null)], 3_600, "pub1"), { delta: incompleteDelta })).toBeUndefined();

    // Schema rejects unsorted keys, unknown asset IDs, and future verifiedAtSec.
    for (const verifiedEmptyExitByAssetId of [
      { gamma: alpha, alpha }, { unknown: alpha }, { alpha: { ...alpha, verifiedAtSec: baseline0.publishedAtSec + 1 } },
    ]) expect(AcceptedPublicationBaselineSchema.safeParse({ ...baseline0, verifiedEmptyExitByAssetId }).success).toBe(false);
  });

  it("handles ungraded tokenized funds in exit expiry, cardDeteriorated exemption, and verified-empty Exit carry", () => {
    const { fixedInput, observation, card, publication, clockSec } = measuredHistoryFixture();
    publication.sourceGenerations.dex = fixedInput.dexGenerationId;
    const baseline = buildBaseline(publication);
    fixedInput.clockSec = clockSec + 10_801;
    fixedInput.dexGenerationId = "dex-liquidity-next";
    const fundNrReason = { code: "tokenized-fund-not-graded" as const, message: "Tokenized fund shares are tracked without a Safety Score grade.", field: null, origin: "asset" as const };
    const ungradedFund = { ...card, ratingStatus: "not-rated" as const, score: null, grade: "NR" as const, breakdowns: null, nrReasons: [fundNrReason] };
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
    expect(resolved).toEqual({ assetIds: ["alpha"], witnessesByAssetId: { alpha: [{
      routeId: observation.routeId, dexGenerationId: fixedInput.dexGenerationId, observationWindowEndedAt: clockSec, freshnessMaxSec: 10_800,
    }] } });
    // Verified-empty Exit witnesses record, carry, and clear for ungraded tokenized funds via internalExitStateByAssetId.
    const recorded = exitWitnesses(publicationAt([ungradedFund], 0, "fund0"), {}, { internalExitStateByAssetId: { alpha: "verified-empty" } });
    expect(recorded).toEqual({
      alpha: { verifiedAtSec: t0, dexGenerationId: "dex-liquidity-1700000000", publicationGenerationId: "report-cards:v9:v1:fund0" },
    });
    const fundPub1 = publicationAt([ungradedFund], 3_600, "fund1");
    expect(exitWitnesses(fundPub1, recorded)).toEqual(recorded);
    expect(exitWitnesses(fundPub1, recorded, { internalExitStateByAssetId: { alpha: "positive-route" } })).toBeUndefined();
    // A weak measured Exit records its payout coins and its own reading; a run that holds it keeps its date, and any other run ends it.
    const weakBase = (weakExitStateByAssetId: object, prior = {}) => exitWitnesses(fundPub1, prior, { weakExitStateByAssetId });
    const measure = (lane: string, chainRows: boolean) => ({ alpha: extractV9WeakExitState(
      { exit: { score: 27, primaryRouteKey: "a", reasons: [], routes: [{ routeKey: "a", capacityPoint: {} }] } } as never,
      { exitRoutes: [{ routeKey: "a", lane, sourceGenerationId: `${lane}:1`, output: { assetKeys: ["usdc-circle"] }, status: { evidenceRefIds: ["a"] } }],
        evidence: [{ evidenceId: "a", sourceId: "report-cards-redemption-route-observation", observedAtSec: t0 + 60 }] } as never,
      50, { chainRows })! });
    const weak = weakBase(measure("redemption", true));
    expect(weak).toEqual({ alpha: { verifiedAtSec: t0 + 60, dexGenerationId: "redemption:1", publicationGenerationId: fundPub1.publicationGenerationId,
      scoreCeiling: 27, payoutKeys: ["usdc-circle"], chainRows: true } });
    expect(weakBase(measure("dex", false))).toEqual({ alpha: { ...weak!.alpha, verifiedAtSec: t0 + 3_600, dexGenerationId: "dex:1", chainRows: undefined } });
    expect(weakBase(measure("dex", false), weak)!.alpha).toHaveProperty("chainRows", true);
    expect(weakBase({ alpha: { heldInputMissingAtSec: t0 + 9 } }, weak)).toEqual({ alpha: { ...weak!.alpha, inputMissingAtSec: t0 + 9 } });
    expect(weakBase({}, weak)).toBeUndefined();
  });

});

const CURRENT_CLOCK_SEC = v9TestClockSec();
const FAR_FUTURE_CLOCK_SEC = 2_000_000_000;

function createUsdcFixedInput(clockSec: number, activeAssetIds = ["usdc-circle"]) {
  const obs = clockSec - 100;
  return createReportCardsFixedInput({
    captureKind: "exact-publication-inputs", activeAssetIds, capturedAt: new Date(clockSec * 1_000).toISOString(),
    sourceGeneration: `report-cards:fixture:${clockSec}`, dexGenerationId: `dex-liquidity-${obs}`, redemptionGenerationId: "redemption-backstops-unavailable",
    registryRevision: "registry:score-trace-reconciliation-fixture", methodologyVersion: SAFETY_SCORE_METHODOLOGY_VERSION, clockSec, updatedAt: clockSec,
    liquidityStale: false, redemptionStale: true, inputFreshness: { dexLiquidity: { updatedAt: obs, ageSeconds: 100, stale: false }, redemptionBackstops: { updatedAt: null, ageSeconds: null, stale: true } },
    pegDataById: {}, activeDepegPeakBpsById: {},
    dexLiqMap: Object.fromEntries(activeAssetIds.map((id) => [id, {
      liquidityScore: 90, concentrationHhi: 0.5, poolCount: 1, chainCount: 1, coverageClass: "primary", coverageConfidence: 1,
      liquidityEvidenceClass: "measured", hasMeasuredLiquidityEvidence: true, effectiveTvlUsd: 1e6, balanceMeasuredTvlUsd: 1e6, organicMeasuredTvlUsd: 1e6, methodologyVersion: "dex:fixture-v1", updatedAt: obs,
    }])),
    redemptionBackstopMap: {}, bluechipMap: {}, resolvedBlacklistStatuses: Object.fromEntries(activeAssetIds.map((id) => [id, false])),
    liveReserveMap: {}, liveReserveProvenanceMap: {}, ...fixtureChainSupply(activeAssetIds.map((id) => TRACKED_META_BY_ID.get(id)!), clockSec),
    dexDeploymentSupplyCoverageById: {}, collateralDriftCoins: [], liveToFallbackCoins: [],
  });
}
const buildUsdcCandidate = (clockSec: number) => buildSafetyScoreV9Candidate({ fixedInput: createUsdcFixedInput(clockSec), publishedAtSec: clockSec + 10 });
const registryCandidate = (...assetIds: string[]) => buildSafetyScoreV9Candidate({
  fixedInput: createUsdcFixedInput(CURRENT_CLOCK_SEC, assetIds), publishedAtSec: CURRENT_CLOCK_SEC + 10, registry: { metaById: TRACKED_META_BY_ID },
});
const plainInput = () => ({ inputHealth: currentInputHealth(), candidate: candidate(), acceptedPublication: null, coverageFloors: [] });

function expectReasonAttributionReconciliation(card: ReturnType<typeof buildUsdcCandidate>["candidate"]["cards"][number]): void {
  for (const item of card.scoreTrace.boundedUncertaintyAttribution.items) {
    if (item.source !== "reason") continue;
    const summary = card.scoreTrace.evidenceResponsibility.summaries.find((c) => c.responsibility === item.responsibility);
    expect(summary, `${item.code}:${item.responsibility}`).toMatchObject({ responsibility: item.responsibility });
    expect(summary!.factCount, `${item.code}:${item.responsibility}`).toBeGreaterThan(0);
    expect(summary!.reasonCodes, `${item.code}:${item.responsibility}`).toContain(item.code);
  }
}

describe("Safety Score V9 score-trace reconciliation", { timeout: 30_000 }, () => {
  it("reconciles aged bounded mechanism attribution to an owned unresolved fact", () => {
    const pipeline = buildUsdcCandidate(FAR_FUTURE_CLOCK_SEC), card = pipeline.candidate.cards[0]!;
    expect(card.scoreTrace.boundedUncertaintyAttribution.items).toContainEqual(expect.objectContaining({ source: "reason", code: "bounded-mechanism-review" }));
    const facts = [...iterateEvidenceResponsibilityFacts(card.scoreTrace.evidenceResponsibility)].map(([reasonCode, , ref, responsibility, , cause]) => ({
      reasonCode, responsibility, cause, sourceGapId: ref === null ? null : resolveCauseGapId(pipeline.candidate, card, ref),
    }));
    for (const item of card.scoreTrace.boundedUncertaintyAttribution.items) {
      if (item.source !== "reason") continue;
      for (const ref of item.causeGapRefs) {
        expect(facts).toContainEqual({ reasonCode: item.code, responsibility: item.responsibility, cause: item.cause, sourceGapId: resolveCauseGapId(pipeline.candidate, card, ref) });
      }
    }
    expectReasonAttributionReconciliation(card);
  });

  it("leaves the current-clock USDC trace free of aged mechanism-review gaps", () => {
    const card = buildUsdcCandidate(CURRENT_CLOCK_SEC).candidate.cards[0]!;
    expect(card.ratingStatus).toBe("rated");
    expect(card.nrReasons).toEqual([]);
    expect(card.scoreTrace.boundedUncertaintyAttribution.items).not.toContainEqual(expect.objectContaining({ code: "bounded-mechanism-review" }));
    expect([...iterateEvidenceResponsibilityFacts(card.scoreTrace.evidenceResponsibility)].some(([code]) => code === "bounded-mechanism-review")).toBe(false);
    expectReasonAttributionReconciliation(card);
  });

  it("binds oracle applicability aliases to existing scoped witnesses without a new gap", () => {
    const assetIds = ["earnusd-lido", "fiusd-sygnum", "xgld-unitas"], pipeline = registryCandidate(...assetIds);
    for (const assetId of assetIds) {
      const asset = pipeline.compiledFacts.assets.find((e) => e.assetId === assetId)!;
      const evaluated = pipeline.evaluatedSet.assets.find((e) => e.assetId === assetId)!;
      const gapId = asset.economicControlReview.oracle.status.applicability.gapId!;
      expect(gapId).toBe(`${assetId}:gap:economic-control:oracle`);
      const reason = evaluated.scoreInput.pillars.control.reasons.find((e) => e.code === "unresolved-oracle-branch-applicability")!;
      expect(reason.sourceGapId).toBe(gapId);
      expect(reason.causeGapIds).toEqual([gapId]);
      expect(reason.cause).toBe(asset.gaps.find((g) => g.gapId === gapId)!.causeProof.cause);
      const card = pipeline.candidate.cards.find((e) => e.id === assetId)!;
      expect([...iterateEvidenceResponsibilityFacts(card.scoreTrace.evidenceResponsibility)].some(([, , ref, , , , refs]) =>
        (ref === null ? refs : [ref]).some((s) => resolveCauseGapId(pipeline.candidate, card, s) === gapId))).toBe(true);
      expectReasonAttributionReconciliation(card);
    }
  });

  it("admits UMINT's reviewed NAV applicability without resolving its undisclosed oracle profile", () => {
    const assetId = "umint-ubs", pipeline = registryCandidate(assetId);
    const asset = pipeline.compiledFacts.assets.find((e) => e.assetId === assetId)!, oracle = asset.economicControlReview.oracle, gapId = `${assetId}:gap:economic-control:oracle`;
    expect(oracle.paths).toEqual([expect.objectContaining({ id: "ethereum:0xc06036793272219179f846ef6bfc3b16e820df0b", observationState: "known", applicability: expect.objectContaining({ state: "required", gapId: null }) })]);
    expect(oracle.status).toMatchObject({ observationState: "bounded-unknown", applicability: { state: "required", gapId: null }, gapIds: [gapId] });
    expect(asset.gaps.find((g) => g.gapId === gapId)!.causeProof).toMatchObject({ cause: "C", assertion: "researched-nondisclosure" });
    const reasons = pipeline.evaluatedSet.assets.find((e) => e.assetId === assetId)!.scoreInput.pillars.control.reasons;
    expect(reasons.some((r) => r.code === "unresolved-oracle-branch-applicability")).toBe(false);
    expect(reasons.find((r) => r.code === "incomplete-oracle-liquidation-branch")).toMatchObject({ sourceGapId: gapId, causeGapIds: [gapId], cause: "C" });
    const card = pipeline.candidate.cards.find((e) => e.id === assetId)!;
    expect([...iterateEvidenceResponsibilityFacts(card.scoreTrace.evidenceResponsibility)].some(([, , ref, , , , refs]) =>
      (ref === null ? refs : [ref]).some((s) => resolveCauseGapId(pipeline.candidate, card, s) === gapId))).toBe(true);
    expectReasonAttributionReconciliation(card);
  });

  it("attributes deployment bridge materiality to factor gaps before aggregate review gaps", () => {
    const assetId = "acred-apollo-securitize", pipeline = registryCandidate(assetId), compiled = structuredClone(pipeline.compiledFacts), asset = compiled.assets[0]!;
    asset.economicControlReview.bridge.status.observationState = "bounded-unknown";
    asset.economicControlReview.bridge.status.applicability.state = "unresolved";
    const broadGap = createV9FactGapV3({
      gapId: `${assetId}:gap:projection-fixture-bridge-review`, reasonCode: "runtime-bridge-materiality-unavailable",
      ownerDomain: "control", policyRuleId: "v9.control.bridge-review", observationState: "bounded-unknown", responsibility: "unresearched",
      path: { kind: "local-component", componentKey: "economic-control:bridge" }, message: "Aggregate bridge materiality remains unresolved.",
    });
    asset.gaps.push(broadGap);
    asset.gaps.sort((l, r) => l.gapId < r.gapId ? -1 : l.gapId > r.gapId ? 1 : 0);
    asset.economicControlReview.bridge.status.gapIds = [broadGap.gapId];
    asset.economicControlReview.bridge.status.applicability.gapId = broadGap.gapId;
    asset.economicControlReview.bridge.status.applicability.rationale = "The deployment supply share is unresolved.";
    const digested = { ...compiled, v9FactSetDigest: computeV9FactSetDigest(compiled) };
    const materialityGapIds = asset.controls.filter((c) => c.controlKind === "bridge" && c.scope === "deployment").flatMap((c) => c.factorStatuses?.materialSupplyShare?.gapIds ?? []);
    expect(materialityGapIds.length).toBeGreaterThan(0);
    const reasons = evaluateV9FactSet(digested, V9_CANDIDATE_POLICY_V1).assets[0]!.scoreInput.pillars.control.reasons.filter((r) => r.code === "runtime-bridge-materiality-unavailable");
    expect(reasons.length).toBeGreaterThan(0);
    for (const reason of reasons) {
      expect(materialityGapIds).toContain(reason.sourceGapId);
      expect(reason.causeGapIds).toEqual([reason.sourceGapId]);
      expect(reason.cause).toBe("U");
    }
    expectReasonAttributionReconciliation(pipeline.candidate.cards[0]!);
  });
});
