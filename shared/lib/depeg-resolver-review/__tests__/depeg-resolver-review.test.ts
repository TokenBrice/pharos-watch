import { describe, expect, it } from "vitest";
import type { DdrHorizon, DdrHorizonCell } from "../../../types/depeg-resolver";
import { DDRR_REVIEWER_VERSION } from "../../methodology-versions/depeg-resolver-constants";
import {
  DdrrRowSchema,
  type DdrrActualEventInput,
  type DdrrAssessmentInput,
  type DdrrV2CoverageInput,
  type DdrrV2InvalidatedPredictionInput,
  reviewDdrrV2Rows,
} from "../index";
import { lookupActualEvent } from "../inputs";
import { classifyActualEpisode, deriveActualOutcome } from "../outcomes";
import { buildDdrrCoverageRow, reviewDepegResolverAssessment, reviewDepegResolverNoCall } from "../review";
import { summarizeDdrrRows } from "../summary";

const STARTED_AT = 90_000;
const LOCKED_AT = STARTED_AT + 24 * 3_600;
const ELIGIBLE_AT = LOCKED_AT;
const PUBLISHED_AT = LOCKED_AT + 300;
const REVIEWED_AT = LOCKED_AT + 10_000;

const horizonCell = (horizon: DdrHorizon, over: Partial<DdrHorizonCell> = {}): DdrHorizonCell => ({
  horizon, state: "benchmarked", probability: 0.5, probabilityDisplay: "45-55%",
  probabilityInterval: { lower: 0.45, upper: 0.55 }, rawAtRisk: 30, uniqueCoins: 10, intervalClosures: 15, intervalNonClosures: 15,
  ...over,
});

const assessment = (over: Partial<DdrrAssessmentInput> = {}): DdrrAssessmentInput => ({
  eventId: 1, currentEventId: 1, incidentKey: "ddr2:fixture00000000000000000000000000", publicPredictionId: 101, assessmentId: 201,
  stablecoinId: "fixture-usd", symbol: "FXUSD", name: "Fixture USD", pegCurrency: "USD", governance: "decentralized", direction: "below",
  startedAt: STARTED_AT, eligibleAt: ELIGIBLE_AT, lockedAt: LOCKED_AT, publishedAt: PUBLISHED_AT, publicationSnapshotToken: "snap-1",
  assessedAt: LOCKED_AT, eventAgeSec: LOCKED_AT - STARTED_AT, checkpoint: "public_prediction",
  methodologyVersion: "2.0", predictionMethodologyVersion: "2.0", predictionPolicyVersion: "sticky-24h-v1",
  resolutionTier: "recovery_likely", durationSuppressed: false, durationSuppressedReason: null,
  predictedRemainingSec: 3_600, iqrRemainingSec: [1_800, 7_200],
  horizonCells: [horizonCell("6h"), horizonCell("24h"), horizonCell("7d"), horizonCell("30d")],
  stratum: "below - moderate - robust - USD", factors: [],
  ...over,
});

const actualEvent = (over: Partial<DdrrActualEventInput> = {}): DdrrActualEventInput => ({
  eventId: 1, currentEventId: 1, startedAt: STARTED_AT, endedAt: LOCKED_AT + 3_600, recoveryPrice: 1,
  stablecoinStatus: "active", terminalObserved: null, terminalEvidenceAt: null, terminalEvidenceInterval: null, terminalEvidencePrecision: null,
  ...over,
});

const coverage = (over: Partial<DdrrV2CoverageInput> = {}): DdrrV2CoverageInput => ({
  eventId: 500, currentEventId: 500, incidentKey: "ddr2:coverage0000000000000000000000000",
  stablecoinId: "coverage-usd", symbol: "COV", name: "Coverage USD", pegCurrency: "USD", governance: "centralized", direction: "below",
  startedAt: STARTED_AT, eligibleAt: ELIGIBLE_AT, sourceEventState: "recovered", actualOutcome: "recovered",
  predictionState: "resolved_before_prediction", actualEndedAt: ELIGIBLE_AT - 1,
  coverageCause: "pre_lock_recovered", operationalCoverageCause: null, outcomeQualityState: "classified",
  ...over,
});

const invalidated = (over: Partial<DdrrV2InvalidatedPredictionInput> = {}): DdrrV2InvalidatedPredictionInput => {
  const erratum = {
    id: 1, state: "invalidated" as const, publicPredictionId: 901, incidentKey: "ddr2:invalid00000000000000000000000000",
    eventId: 900, assessmentId: 902, reason: "event_identity_error" as const, createdAt: REVIEWED_AT,
    operatorNote: "source event repaired", rowHashBefore: "old-hash", replacementAssessmentId: null, replacementRowHash: null, createdBy: "ddrr-test",
  };
  return {
    eventId: 900, currentEventId: 900, incidentKey: "ddr2:invalid00000000000000000000000000",
    stablecoinId: "invalid-usd", symbol: "INV", name: "Invalid USD", pegCurrency: "USD", governance: "decentralized", direction: "below",
    startedAt: STARTED_AT, eligibleAt: ELIGIBLE_AT, publicPredictionId: 901, assessmentId: 902,
    predictionMethodologyVersion: "2.0", predictionPolicyVersion: "sticky-24h-v1",
    lockedAt: LOCKED_AT, publishedAt: PUBLISHED_AT, publicationSnapshotToken: "snap-invalid", originalKind: "no_call",
    originalOutcome: {
      lockedAt: LOCKED_AT, eventAgeAtLockSec: LOCKED_AT - STARTED_AT, missingReasons: ["insufficient_signal"],
      relatedContext: { dewsBand: null, dewsScore: null, liquidityScore: null, safetyGrade: null, safetyScore: null, supplyChange7dPct: null, supplyChange30dPct: null, mintSurge: null },
    },
    latestErratum: erratum, errataCount: 1, errataHistory: [erratum],
    ...over,
  };
};

const review = (a: Partial<DdrrAssessmentInput> = {}, e: Partial<DdrrActualEventInput> = {}, now = REVIEWED_AT) =>
  reviewDepegResolverAssessment(assessment(a), actualEvent(e), now);
const allMetrics = (rows: Parameters<typeof summarizeDdrrRows>[0]) =>
  summarizeDdrrRows(rows).byPredictionPolicy.find((s) => s.segmentKind === "all")!.metrics;
const failedPub = (publicPredictionId: number, assessmentId: number, rowHash = "hash") => ({
  publicPredictionId, assessmentId, lockedAt: LOCKED_AT, outcomeKind: "prediction" as const,
  rowHash, sealedPayloadRedacted: true as const, lastAttemptedAt: LOCKED_AT + 60,
});
const suppressed = (over: Partial<DdrrAssessmentInput> = {}): Partial<DdrrAssessmentInput> =>
  ({ durationSuppressed: true, predictedRemainingSec: null, iqrRemainingSec: null, ...over });
const activeCov = (incidentKey: string, predictionState: DdrrV2CoverageInput["predictionState"], coverageCause: DdrrV2CoverageInput["coverageCause"], over: Partial<DdrrV2CoverageInput> = {}) =>
  coverage({ incidentKey, predictionState, coverageCause, sourceEventState: "active", actualEndedAt: null, ...over });

describe("DDRR row contract", () => {
  it("bumps the public reviewer version and emits discriminated prediction rows", () => {
    const row = review();
    expect(DDRR_REVIEWER_VERSION).toBe("ddr-reviewer-v5");
    expect(row).toMatchObject({ kind: "prediction_review", predictionState: "frozen", lockedAt: LOCKED_AT, actual: { kind: "recovered" } });
    expect(DdrrRowSchema.parse(row)).toEqual(row);
  });

  it("emits coverage and invalidated rows that satisfy the public schema", () => {
    const { rows } = reviewDdrrV2Rows({ coverageRows: [coverage()], invalidatedPredictions: [invalidated()], nowSec: REVIEWED_AT });
    expect(rows.map((r) => r.kind)).toEqual(["coverage", "invalidated_prediction"]);
    expect(rows.map((r) => DdrrRowSchema.parse(r))).toEqual(rows);
  });

  it("carries the actual outcome on coverage rows alongside the source state", () => {
    const row = buildDdrrCoverageRow(coverage({ sourceEventState: "active", actualOutcome: "still_open" }));
    expect(row).toMatchObject({ sourceEventState: "active", actualOutcome: "still_open" });
    expect(DdrrRowSchema.parse(row)).toEqual(row);
    const { actualOutcome, ...withoutOutcome } = row;
    expect(actualOutcome).toBe("still_open");
    expect(() => DdrrRowSchema.parse(withoutOutcome)).toThrow(/actualOutcome/);
  });

  it("carries additive auto-repair and split lineage through review rows", () => {
    const reviewRow = review({ lineage: { autoRepaired: true, repairSources: ["ddr-worker:auto-sealed-tail"] } });
    const { rows } = reviewDdrrV2Rows({
      coverageRows: [coverage({ lineage: { parentIncidentKey: "ddr2:parent" } })],
      invalidatedPredictions: [invalidated({ lineage: { autoRepaired: true, repairSources: ["ddr-worker:repair-task-runner-v1"], parentIncidentKey: "ddr2:parent" } })],
      nowSec: REVIEWED_AT,
    });
    expect(reviewRow.lineage).toEqual({ autoRepaired: true, repairSources: ["ddr-worker:auto-sealed-tail"] });
    expect(rows[0]?.lineage).toEqual({ parentIncidentKey: "ddr2:parent" });
    expect(rows[1]?.lineage).toEqual({ autoRepaired: true, repairSources: ["ddr-worker:repair-task-runner-v1"], parentIncidentKey: "ddr2:parent" });
    expect(DdrrRowSchema.parse(reviewRow)).toEqual(reviewRow);
    expect(rows.map((r) => DdrrRowSchema.parse(r))).toEqual(rows);
  });
});

describe("DDRR scoring", () => {
  it.each([
    ["malformed_assessment_timestamp", { lockedAt: Number.NaN }, actualEvent()],
    ["assessment_before_event_start", { lockedAt: STARTED_AT - 1 }, actualEvent()],
    ["source_event_missing", {}, null],
    ["event_id_mismatch", {}, actualEvent({ eventId: 2 })],
    ["malformed_event_start", {}, actualEvent({ startedAt: Number.NaN })],
    ["malformed_event_end", {}, actualEvent({ endedAt: Number.NaN })],
    ["malformed_recovery_price", {}, actualEvent({ endedAt: LOCKED_AT + 100, recoveryPrice: 0 })],
    ["recovery_price_without_event_end", {}, actualEvent({ endedAt: null, recoveryPrice: 1 })],
    ["event_end_before_event_start", {}, actualEvent({ endedAt: STARTED_AT - 1, recoveryPrice: null })],
    ["event_end_before_review_anchor", {}, actualEvent({ endedAt: LOCKED_AT - 1, recoveryPrice: 1 })],
  ])("pins data issue reason %s", (reason, assessmentOverrides, eventInput) => {
    expect(deriveActualOutcome(assessment(assessmentOverrides as Partial<DdrrAssessmentInput>), eventInput).dataIssueReason).toBe(reason);
  });

  it("classifies orphan-closed source rows as visible data issues, not terminal wins", () => {
    expect(review({}, { endedAt: LOCKED_AT + 3_600, recoveryPrice: null, stablecoinStatus: "active" }))
      .toMatchObject({ actual: { kind: "orphan_closed", actualEndedAt: LOCKED_AT + 3_600 }, verdictReview: "data_issue", durationReview: "data_issue" });
    expect(review({}, { endedAt: LOCKED_AT + 3_600, recoveryPrice: 1.02, closeReason: "superseded-direction" }))
      .toMatchObject({ actual: { kind: "orphan_closed" }, verdictReview: "data_issue" });
    expect(review({}, { endedAt: LOCKED_AT + 3_600, recoveryPrice: null, closeReason: "recovered-native" }))
      .toMatchObject({ actual: { kind: "recovered" }, verdictReview: "correct_recoverable" });
  });

  it("computes duration errors from lockedAt instead of an earlier diagnostic assessment time", () => {
    expect(review(
      { assessedAt: STARTED_AT + 3_600, lockedAt: LOCKED_AT, predictedRemainingSec: 3_600, iqrRemainingSec: [1_800, 7_200] },
      { endedAt: LOCKED_AT + 4_000, recoveryPrice: 1 },
    )).toMatchObject({ actualRemainingSec: 4_000, signedDurationErrorSec: 400, absoluteDurationErrorSec: 400, durationReview: "inside_band" });
  });

  it("treats event endings before lockedAt as duration data issues", () => {
    expect(review({ assessedAt: STARTED_AT + 3_600, lockedAt: LOCKED_AT }, { endedAt: LOCKED_AT - 1, recoveryPrice: 1 }))
      .toMatchObject({ actual: { kind: "data_issue" }, durationReview: "data_issue", actualRemainingSec: null });
  });

  it("scores terminal outcomes for verdict but leaves duration unscored", () => {
    expect(review({}, { endedAt: null, recoveryPrice: null, stablecoinStatus: "frozen" })).toMatchObject({ verdictReview: "false_recoverable" });
    expect(review({ resolutionTier: "recovery_unlikely" }, { endedAt: null, recoveryPrice: null, stablecoinStatus: "frozen" }))
      .toMatchObject({ actual: { kind: "terminal" }, verdictReview: "correct_terminal", durationReview: "duration_unscored" });
  });

  it("classifies terminal evidence settled before the lock as curation debt, not a forecast outcome", () => {
    const reviewedAfterSixHours = LOCKED_AT + 7 * 3_600;
    const settled = review({ resolutionTier: "at_risk" }, {
      endedAt: null, recoveryPrice: null, terminalObserved: true,
      terminalEvidenceAt: LOCKED_AT - 2 * 86_400, terminalEvidenceInterval: { start: LOCKED_AT - 2 * 86_400, end: LOCKED_AT - 86_400 }, terminalEvidencePrecision: "day",
    }, reviewedAfterSixHours);
    const straddling = review({ resolutionTier: "at_risk" }, {
      endedAt: null, recoveryPrice: null, terminalObserved: true,
      terminalEvidenceAt: LOCKED_AT - 3_600, terminalEvidenceInterval: { start: LOCKED_AT - 3_600, end: LOCKED_AT + 82_800 }, terminalEvidencePrecision: "day",
    }, reviewedAfterSixHours);
    expect(settled).toMatchObject({ actual: { kind: "terminal" }, verdictReview: "terminal_at_lock" });
    expect(straddling.verdictReview).toBe("risk_noted_terminal");
    expect(allMetrics([settled, straddling])).toMatchObject({ terminalAtLockCount: 1, recoveryLikelihoodScoredCount: 1, terminalOutcomeCount: 1 });
    const settledHeadline = summarizeDdrrRows([settled]).headline;
    expect(settled.horizonReviews.find((r) => r.horizon === "6h")).toMatchObject({ result: "unscored" });
    expect(settledHeadline.horizonHitRates.find((c) => c.horizon === "6h")).toEqual({ horizon: "6h", scored: 0, hits: 0, misses: 0, hitRate: null });
    expect(settledHeadline.horizonSkill?.find((c) => c.horizon === "6h")).toEqual({ horizon: "6h", scored: 0, brier: null, baseRateBrier: null, brierSkill: null });
    expect(straddling.horizonReviews.find((r) => r.horizon === "6h")).toMatchObject({ result: "miss" });
  });

  it("grades a still-open incident past its upper band as slower than band", () => {
    const overdue = review({ iqrRemainingSec: [1_800, 7_200] }, { endedAt: null, recoveryPrice: null }, LOCKED_AT + 7_201);
    const notYet = review({ iqrRemainingSec: [1_800, 7_200] }, { endedAt: null, recoveryPrice: null }, LOCKED_AT + 7_200);
    expect(overdue).toMatchObject({ durationReview: "slower_than_band", withinIqr: false, signedDurationErrorSec: null });
    expect(notYet).toMatchObject({ durationReview: "duration_unscored", withinIqr: null });
    expect(allMetrics([overdue])).toMatchObject({ overdueOpenCount: 1, iqrScoredCount: 1, withinIqrCount: 0, durationScoredCount: 0 });
  });

  it("reports skill against the always-recover baseline, tier outcomes and log-ratio duration error", () => {
    const rows = [
      review({ eventId: 1, incidentKey: "ddr2:a" }, { endedAt: LOCKED_AT + 7_200 }),
      review({ eventId: 2, incidentKey: "ddr2:b", resolutionTier: "at_risk" }, { eventId: 2, currentEventId: 2, endedAt: LOCKED_AT + 14_400 }),
      review(suppressed({ eventId: 3, incidentKey: "ddr2:c", resolutionTier: "recovery_unlikely" }), { eventId: 3, currentEventId: 3, endedAt: LOCKED_AT + 3_600 }),
    ];
    const metrics = allMetrics(rows);
    expect(metrics).toMatchObject({
      recoveryLikelihoodCorrectCount: 2, recoveryLikelihoodScoredCount: 3, baselineRecoverableCorrectCount: 3,
      terminalCallCount: 1, terminalCallCorrectCount: 0, terminalOutcomeCount: 0, within2xCount: 1,
      tierOutcomes: [
        { tier: "recovery_likely", recovered: 1, terminal: 0 },
        { tier: "at_risk", recovered: 1, terminal: 0 },
        { tier: "recovery_unlikely", recovered: 1, terminal: 0 },
      ],
    });
    expect(metrics.medianLog2DurationRatio).toBeCloseTo(1.5, 9);
  });

  it("scores horizon Brier skill on every matured horizon against a leave-one-out base rate", () => {
    const rows = [0, 1, 2, 3].map((i) => review(
      { eventId: i + 1, incidentKey: `ddr2:h${i}`, horizonCells: [horizonCell("6h", { probability: i < 2 ? 0.9 : 0.1 })] },
      { eventId: i + 1, currentEventId: i + 1, endedAt: i < 2 ? LOCKED_AT + 3_600 : null, recoveryPrice: i < 2 ? 1 : null },
      LOCKED_AT + 30 * 86_400,
    ));
    const skill = allMetrics(rows).horizonSkill!.find((c) => c.horizon === "6h")!;
    expect(skill).toMatchObject({ scored: 4, brier: expect.closeTo(0.01, 9), baseRateBrier: expect.closeTo(4 / 9, 9), brierSkill: expect.closeTo(1 - 0.01 / (4 / 9), 9) });
  });

  it("lets terminal evidence at or before recovery time take outcome precedence", () => {
    expect(review({ resolutionTier: "recovery_unlikely" }, { endedAt: LOCKED_AT + 4_000, recoveryPrice: 1, terminalObserved: true, terminalEvidenceAt: LOCKED_AT + 3_000 }))
      .toMatchObject({ actual: { kind: "terminal" }, verdictReview: "correct_terminal", durationReview: "duration_unscored" });
  });

  it("does not treat overlapping coarse terminal evidence as settled before recovery", () => {
    const row = review({ resolutionTier: "recovery_likely" }, {
      endedAt: LOCKED_AT + 4_000, recoveryPrice: 1, terminalObserved: true, terminalEvidenceAt: LOCKED_AT + 3_000,
      terminalEvidenceInterval: { start: LOCKED_AT + 3_000, end: LOCKED_AT + 5_000 }, terminalEvidencePrecision: "day",
    });
    expect(row).toMatchObject({ actual: { kind: "recovered" }, verdictReview: "correct_recoverable", actualRemainingSec: 4_000 });
    expect(row.durationReview).not.toBe("duration_unscored");
  });

  it.each([
    { terminalEvidenceAt: LOCKED_AT + 5_000, terminalEvidenceInterval: null, terminalEvidencePrecision: "unknown" as const },
    { terminalEvidenceAt: LOCKED_AT + 3_000, terminalEvidenceInterval: { start: LOCKED_AT + 3_000, end: LOCKED_AT + 5_000 }, terminalEvidencePrecision: "day" as const },
    { terminalEvidenceAt: LOCKED_AT + 3_000, terminalEvidenceInterval: { start: LOCKED_AT + 3_000, end: LOCKED_AT + 30 * 86400 }, terminalEvidencePrecision: "month" as const },
  ])("preserves recovery before later or unsettled terminal evidence ($terminalEvidencePrecision)", (evidence) => {
    const ev = actualEvent({ endedAt: LOCKED_AT + 4_000, closeReason: "recovered-native", recoveryPrice: null, stablecoinStatus: "frozen", terminalObserved: true, ...evidence });
    expect(classifyActualEpisode(ev)).toBe("recovered");
    expect(reviewDepegResolverAssessment(assessment(), ev, REVIEWED_AT))
      .toMatchObject({ sourceEventState: "recovered", actual: { kind: "recovered" }, verdictReview: "correct_recoverable" });
  });

  it("reviews horizons as hit, miss, pending, or unscored from lock-time horizons", () => {
    expect(review({ horizonCells: [horizonCell("6h")] }, { endedAt: LOCKED_AT + 3_600, recoveryPrice: 1 }).horizonReviews[0])
      .toMatchObject({ horizon: "6h", result: "hit", horizonElapsed: true, resolvedWithinHorizon: true });
    expect(review({ horizonCells: [horizonCell("6h")] }, { endedAt: null, recoveryPrice: null }, LOCKED_AT + 7 * 3_600).horizonReviews[0])
      .toMatchObject({ horizon: "6h", result: "miss", horizonElapsed: true, resolvedWithinHorizon: false });
    expect(review({ horizonCells: [horizonCell("6h")] }, { endedAt: null, recoveryPrice: null }, LOCKED_AT + 3_600).horizonReviews[0])
      .toMatchObject({ horizon: "6h", result: "pending", horizonElapsed: false, resolvedWithinHorizon: false });
    expect(review({ horizonCells: [horizonCell("6h", { state: "unsupported", probability: null, probabilityDisplay: null })] }, { endedAt: LOCKED_AT + 3_600, recoveryPrice: 1 }).horizonReviews[0])
      .toMatchObject({ horizon: "6h", result: "unscored", horizonElapsed: true, resolvedWithinHorizon: true });
  });
});

describe("DDRR coverage metrics", () => {
  it("excludes no-calls and coverage rows from accuracy denominators", () => {
    const { summary } = reviewDdrrV2Rows({
      assessments: [
        assessment({ eventId: 1, incidentKey: "ddr2:pred1", resolutionTier: "recovery_likely" }),
        assessment({ eventId: 2, incidentKey: "ddr2:pred2", resolutionTier: "recovery_unlikely" }),
      ],
      noCalls: [assessment(suppressed({ eventId: 3, incidentKey: "ddr2:nocall", resolutionTier: "insufficient_signal", durationSuppressedReason: "insufficient_signal" }))],
      coverageRows: [coverage({ incidentKey: "ddr2:resolved", predictionState: "resolved_before_prediction" })],
      actualEventsById: new Map([1, 2, 3].map((eventId) => [eventId, actualEvent({ eventId, endedAt: LOCKED_AT + 100, recoveryPrice: 1 })])),
      nowSec: REVIEWED_AT,
    });
    expect(summary.headline).toMatchObject({
      lockedPredictionCount: 2, noCallCount: 1, resolvedBeforePredictionCount: 1,
      recoveryLikelihoodScoredCount: 2, recoveryLikelihoodAccuracyPct: 0.5, predictionRatePct: 2 / 3,
    });
    const ev = actualEvent();
    expect([new Map([[4, ev]]), { 4: ev }, {}].map((lookup) => lookupActualEvent(lookup, 4))).toEqual([ev, ev, null]);
  });

  it("uses denominator-safe percentages for empty policy universes", () => {
    expect(summarizeDdrrRows([]).headline).toMatchObject({
      policyUniverseIncidentCount: 0, predictionRatePct: null, stateAssignedPct: null, invalidatedPct: null,
    });
  });

  it("counts pending published forecasts separately from unpublished lock coverage", () => {
    const pending = review({}, { endedAt: null, recoveryPrice: null });
    const pendingLock = buildDdrrCoverageRow(activeCov("pending-lock", "pending_lock", "active_pending_lock", { actualOutcome: "still_open" }));
    expect(pending.verdictReview).toBe("pending");
    const summary = summarizeDdrrRows([pending, pendingLock]);
    expect(summary.headline).toMatchObject({ pendingRecoveryLikelihoodCount: 1, pendingLockCount: 1, recoveryLikelihoodScoredCount: 0 });
    expect(summarizeDdrrRows([pendingLock]).headline.pendingRecoveryLikelihoodCount).toBe(0);
    expect(summarizeDdrrRows([]).headline.pendingRecoveryLikelihoodCount).toBe(0);
    expect(summary.byPredictionPolicy.find((s) => s.segmentKind === "coverage")?.metrics.pendingRecoveryLikelihoodCount).toBe(0);
  });

  it.each([19, 20])("scopes pending forecasts with headline accuracy at %i current-policy outcomes", (count) => {
    const current = Array.from({ length: count }, (_, i) => review({ incidentKey: `current-${i}` }));
    const old = review({ incidentKey: "old-scored", predictionPolicyVersion: "legacy-policy" });
    const pending = ["sticky-24h-v1", "legacy-policy"].map((predictionPolicyVersion) =>
      review({ incidentKey: `pending-${predictionPolicyVersion}`, predictionPolicyVersion }, { endedAt: null, recoveryPrice: null }));
    const summary = summarizeDdrrRows([...current, old, ...pending]);
    expect(summary.headlineScope).toBe(count === 20 ? "current_policy" : "all_ddrv2");
    expect(summary.headline).toMatchObject({ recoveryLikelihoodScoredCount: 20, pendingRecoveryLikelihoodCount: count === 20 ? 1 : 2 });
    expect(summary.byPredictionPolicy.find((s) => s.segmentKind === "all")?.metrics.pendingRecoveryLikelihoodCount).toBe(2);
  });

  it("calibrates horizon probabilities against scored duration outcomes", () => {
    const rows = [[0.2, 3], [0.6, 12], [0.9, 3]].map(([probability, hrs]) => review(
      { horizonCells: [horizonCell("6h", { probability })] },
      { endedAt: LOCKED_AT + hrs * 3_600, recoveryPrice: 1 },
      LOCKED_AT + 24 * 3_600,
    ));
    const cal = summarizeDdrrRows(rows).headline.horizonCalibration;
    expect(cal.find((r) => r.horizon === "6h")).toMatchObject({
      scored: 3, meanPredictedProbability: expect.closeTo(1.7 / 3), realizedClosureShare: expect.closeTo(2 / 3),
      biasPp: expect.closeTo(-10), zScore: expect.closeTo(0.3 / 0.7),
    });
    expect(cal.find((r) => r.horizon === "24h")).toEqual({
      horizon: "24h", scored: 0, meanPredictedProbability: null, realizedClosureShare: null, biasPp: null, zScore: null,
    });
  });

  it("uses current policy as the headline once it has enough scored rows", () => {
    const currentRows = Array.from({ length: 20 }, (_, i) => review({ eventId: i + 1, incidentKey: `ddr2:current-${i}`, publicPredictionId: i + 1 }, { eventId: i + 1 }));
    const oldRows = Array.from({ length: 20 }, (_, i) => review(
      { eventId: 100 + i, incidentKey: `ddr2:old-${i}`, publicPredictionId: 100 + i, predictionPolicyVersion: "legacy-policy", resolutionTier: "recovery_unlikely" },
      { eventId: 100 + i },
    ));
    const summary = summarizeDdrrRows([...oldRows, ...currentRows]);
    expect(summary.headlineScope).toBe("current_policy");
    expect(summary.headline).toMatchObject({
      recoveryLikelihoodScoredCount: 20, recoveryLikelihoodAccuracyPct: 1,
      falseTerminalCount: 0, falseRecoverableCount: 0, withinIqrCount: 20, iqrScoredCount: 20,
    });
    expect(summary.byPredictionPolicy.find((s) => s.segmentKind === "all")?.metrics).toMatchObject({ falseTerminalCount: 20, iqrScoredCount: 40 });
  });

  it("changes only accuracy scope at 20 current-policy outcomes, retaining all coverage debt", () => {
    const currentRows = Array.from({ length: 20 }, (_, i) => review({ eventId: i + 1, incidentKey: `ddr2:current-${i}`, publicPredictionId: i + 1 }, { eventId: i + 1 }));
    const oldRow = review({ incidentKey: "ddr2:old", predictionPolicyVersion: "legacy-policy", resolutionTier: "recovery_unlikely" });
    const debt = [
      coverage({ incidentKey: "ddr2:missed", predictionState: "missed_lock_recovered", coverageCause: "lock_missed", operationalCoverageCause: "lock_missed" }),
      coverage({ incidentKey: "ddr2:failed", predictionState: "publication_failed", coverageCause: "publication_failed" }),
      activeCov("ddr2:retry", "publication_retry_pending", "publication_retry_pending", { actualOutcome: "still_open" }),
      activeCov("ddr2:pending", "pending_lock", "active_pending_lock", { actualOutcome: "still_open" }),
    ].map(buildDdrrCoverageRow);
    const noCall = reviewDepegResolverNoCall(assessment({ incidentKey: "ddr2:no-call", resolutionTier: "insufficient_signal" }), actualEvent(), REVIEWED_AT);
    for (const currentCount of [19, 20]) {
      const summary = summarizeDdrrRows([...currentRows.slice(0, currentCount), oldRow, noCall, ...debt]);
      const all = summary.byPredictionPolicy.find((s) => s.segmentKind === "all")!.metrics;
      expect(summary.headlineScope).toBe(currentCount === 20 ? "current_policy" : "all_ddrv2");
      expect(summary.headline).toMatchObject({
        policyUniverseIncidentCount: currentCount + 6, lockedPredictionCount: currentCount + 1, noCallCount: 1,
        missedLockRecoveredCount: 1, publicationFailedCount: 1, publicationRetryPendingCount: 1, pendingLockCount: 1,
        predictionRatePct: all.predictionRatePct, operationalMissRatePct: all.operationalMissRatePct,
        stateAssignedPct: all.stateAssignedPct, finalizedCoveragePct: all.finalizedCoveragePct,
        recoveryLikelihoodScoredCount: 20, recoveryLikelihoodAccuracyPct: currentCount === 20 ? 1 : 19 / 20,
      });
    }
  });

  it("accounts for missed-lock coverage debt without scoring it as accuracy", () => {
    const row = buildDdrrCoverageRow(coverage({
      incidentKey: "ddr2:missed", predictionState: "missed_lock_recovered", coverageCause: "lock_missed",
      operationalCoverageCause: "lock_missed", actualEndedAt: ELIGIBLE_AT,
    }));
    expect(summarizeDdrrRows([row]).headline).toMatchObject({
      missedLockRecoveredCount: 1, missedNoPredictionCount: 1, missedOperationalLockCount: 1,
      recoveryLikelihoodScoredCount: 0, operationalMissRatePct: 1,
    });
  });

  it("counts publication retry and failure separately from scored predictions", () => {
    const { summary } = reviewDdrrV2Rows({
      coverageRows: [
        coverage({ incidentKey: "ddr2:retry", predictionState: "publication_retry_pending", coverageCause: "publication_retry_pending", sourceEventState: "active" }),
        coverage({ incidentKey: "ddr2:failed", predictionState: "publication_failed", coverageCause: "publication_failed", sourceEventState: "recovered", failedPublication: failedPub(1, 2) }),
      ],
      nowSec: REVIEWED_AT,
    });
    expect(summary.headline).toMatchObject({ publicationRetryPendingCount: 1, publicationFailedCount: 1, lockedPredictionCount: 0, predictionRatePct: 0 });
  });

  it("keeps operational miss rate bounded when one coverage row has overlapping failure causes", () => {
    const row = buildDdrrCoverageRow(coverage({
      incidentKey: "ddr2:failed-after-miss", predictionState: "publication_failed", coverageCause: "publication_failed",
      operationalCoverageCause: "lock_missed", sourceEventState: "recovered", actualEndedAt: ELIGIBLE_AT + 3600, failedPublication: failedPub(7, 8),
    }));
    expect(summarizeDdrrRows([row]).headline).toMatchObject({ missedOperationalLockCount: 1, publicationFailedCount: 1, operationalMissRatePct: 1 });
  });

  it("counts an incident once when its assigned state also has an operational cause", () => {
    const { summary } = reviewDdrrV2Rows({
      coverageRows: [
        coverage({ incidentKey: "ddr2:overlap", predictionState: "data_quality_gap", coverageCause: "data_quality_gap", operationalCoverageCause: "cron_gap", outcomeQualityState: "data_quality_gap" }),
        coverage({ incidentKey: "ddr2:resolved-control" }),
      ],
      nowSec: REVIEWED_AT,
    });
    expect(summary.headline).toMatchObject({ policyUniverseIncidentCount: 2, dataQualityGapCount: 1, missedLockDataQualityGapCount: 1, stateAssignedPct: 1 });
  });

  it("reports an incident with conflicting rows as unassigned instead of over-assigning the universe", () => {
    const { summary } = reviewDdrrV2Rows({
      assessments: [assessment({ incidentKey: "ddr2:conflict" })],
      coverageRows: [activeCov("ddr2:conflict", "pending_lock", "active_pending_lock")],
      actualEventsById: new Map([[1, actualEvent({ endedAt: LOCKED_AT + 3_600, recoveryPrice: 1 })]]),
      nowSec: REVIEWED_AT,
    });
    expect(summary.headline).toMatchObject({
      policyUniverseIncidentCount: 1, lockedPredictionCount: 1, pendingLockCount: 1, stateAssignedPct: 0, finalizedCoveragePct: 0,
    });
  });

  it("pins coverage state counts separately from operational-cause filters", () => {
    const { summary } = reviewDdrrV2Rows({
      coverageRows: [
        activeCov("ddr2:pending", "pending_lock", "active_pending_lock"),
        activeCov("ddr2:deferred", "lock_deferred", "active_lock_deferred"),
        coverage({ incidentKey: "ddr2:resolved", predictionState: "resolved_before_prediction" }),
        coverage({ incidentKey: "ddr2:terminal", predictionState: "terminal_before_prediction", coverageCause: "pre_lock_terminal", sourceEventState: "terminal", actualEndedAt: null }),
        coverage({ incidentKey: "ddr2:data-quality-operational", predictionState: "data_quality_gap", coverageCause: "data_quality_gap", operationalCoverageCause: "cron_gap", outcomeQualityState: "data_quality_gap" }),
        coverage({ incidentKey: "ddr2:data-quality-confirmation", predictionState: "data_quality_gap", coverageCause: "data_quality_gap", operationalCoverageCause: "confirmation_time_unknown", outcomeQualityState: "data_quality_gap" }),
        coverage({ incidentKey: "ddr2:orphan-operational", predictionState: "orphan_closed", coverageCause: "orphan_closed", operationalCoverageCause: "system_deferral", sourceEventState: "orphan_closed", outcomeQualityState: "orphan_closed" }),
        coverage({ incidentKey: "ddr2:orphan-source", predictionState: "orphan_closed", coverageCause: "orphan_closed", sourceEventState: "orphan_closed", outcomeQualityState: "orphan_closed" }),
        coverage({ incidentKey: "ddr2:missed-recovered", predictionState: "missed_lock_recovered", coverageCause: "lock_missed", operationalCoverageCause: "lock_missed" }),
        coverage({ incidentKey: "ddr2:missed-terminal", predictionState: "missed_lock_terminal", coverageCause: "terminal_time_unknown", operationalCoverageCause: "lock_missed", sourceEventState: "terminal", actualEndedAt: null }),
        coverage({ incidentKey: "ddr2:failed", predictionState: "publication_failed", coverageCause: "publication_failed", failedPublication: failedPub(11, 12, "failed-hash") }),
        activeCov("ddr2:retry", "publication_retry_pending", "publication_retry_pending"),
      ],
      nowSec: REVIEWED_AT,
    });
    expect(summary.headline).toMatchObject({
      policyUniverseIncidentCount: 12, activeEligibleIncidentCount: 3, pendingLockCount: 1, lockDeferredCount: 1,
      resolvedBeforePredictionCount: 1, terminalBeforePredictionCount: 1, dataQualityGapCount: 2, orphanClosedCount: 2,
      missedLockRecoveredCount: 1, missedLockTerminalCount: 1, missedLockOrphanClosedCount: 1, missedLockDataQualityGapCount: 1,
      missedNoPredictionCount: 4, publicationFailedCount: 1, publicationRetryPendingCount: 1, confirmationTimeUnknownCount: 1,
      missedOperationalLockCount: 4, currentEligibleOpportunityCount: 7, finalizedOpportunityCount: 5,
      finalizedCoveragePct: 0.75, operationalMissRatePct: 0.7142857142857143,
    });
  });

  it("tracks invalidations separately and includes them in trust denominators", () => {
    const { rows, summary } = reviewDdrrV2Rows({
      assessments: [assessment({ incidentKey: "ddr2:locked" })],
      invalidatedPredictions: [invalidated()],
      actualEventsById: new Map([[1, actualEvent({ endedAt: LOCKED_AT + 100, recoveryPrice: 1 })]]),
      nowSec: REVIEWED_AT,
    });
    expect(rows.find((r) => r.kind === "invalidated_prediction")?.predictionState).toBe("invalidated");
    expect(summary.headline).toMatchObject({
      lockedPredictionCount: 1, invalidatedPredictionCount: 1, predictionRatePct: 0.5, invalidationAdjustedPredictionRatePct: 1,
    });
    expect(summary.headline.invalidatedByReason).toEqual({ event_identity_error: 1 });
  });

  it("pins headline and segment metrics for mixed DDRR row structures", () => {
    const { summary } = reviewDdrrV2Rows({
      assessments: [
        assessment({ eventId: 1, incidentKey: "ddr2:correct", publicPredictionId: 1 }),
        assessment(suppressed({ eventId: 2, incidentKey: "ddr2:false-terminal", publicPredictionId: 2, resolutionTier: "recovery_unlikely", durationSuppressedReason: "verdict_terminal" })),
      ],
      noCalls: [assessment(suppressed({ eventId: 3, incidentKey: "ddr2:no-call", publicPredictionId: 3, resolutionTier: "insufficient_signal", durationSuppressedReason: "insufficient_signal" }))],
      invalidatedPredictions: [invalidated({ incidentKey: "ddr2:invalidated", publicPredictionId: 4 })],
      coverageRows: [activeCov("ddr2:pending", "pending_lock", "active_pending_lock")],
      actualEventsById: new Map([
        [1, actualEvent({ eventId: 1, endedAt: LOCKED_AT + 3_600, recoveryPrice: 1 })],
        [2, actualEvent({ eventId: 2, endedAt: LOCKED_AT + 3_600, recoveryPrice: 1 })],
        [3, actualEvent({ eventId: 3, endedAt: null, recoveryPrice: null })],
      ]),
      nowSec: REVIEWED_AT,
    });
    expect(summary.headlineScope).toBe("insufficient_data");
    expect(summary.headline).toMatchObject({
      policyUniverseIncidentCount: 5, lockedPredictionCount: 2, noCallCount: 1, invalidatedPredictionCount: 1,
      pendingLockCount: 1, recoveryLikelihoodCorrectCount: 1, recoveryLikelihoodScoredCount: 2, durationScoredCount: 1,
      predictionRatePct: 0.5, invalidationAdjustedPredictionRatePct: 0.75, decisionProgressPct: 1, stateAssignedPct: 1, finalizedCoveragePct: 0.8,
    });
    expect(summary.byPredictionPolicy.map((s) => ({
      segmentKind: s.segmentKind, predictionMethodologyVersion: s.predictionMethodologyVersion, predictionPolicyVersion: s.predictionPolicyVersion,
      policyUniverseIncidentCount: s.metrics.policyUniverseIncidentCount, lockedPredictionCount: s.metrics.lockedPredictionCount,
      noCallCount: s.metrics.noCallCount, invalidatedPredictionCount: s.metrics.invalidatedPredictionCount, pendingLockCount: s.metrics.pendingLockCount,
    }))).toEqual([
      { segmentKind: "prediction_policy", predictionMethodologyVersion: "2.0", predictionPolicyVersion: "sticky-24h-v1", policyUniverseIncidentCount: 4, lockedPredictionCount: 2, noCallCount: 1, invalidatedPredictionCount: 1, pendingLockCount: 0 },
      { segmentKind: "coverage", predictionMethodologyVersion: null, predictionPolicyVersion: null, policyUniverseIncidentCount: 1, lockedPredictionCount: 0, noCallCount: 0, invalidatedPredictionCount: 0, pendingLockCount: 1 },
      { segmentKind: "all", predictionMethodologyVersion: null, predictionPolicyVersion: null, policyUniverseIncidentCount: 5, lockedPredictionCount: 2, noCallCount: 1, invalidatedPredictionCount: 1, pendingLockCount: 1 },
    ]);
  });
});
