import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import { isDexExitRouteCoverageComplete } from "@shared/lib/p4-exit-route-capability-policy";
import { getDexMeasuredExecutionFreshnessMaxSec } from "@shared/types/measured-execution";
import { DEX_MEASURED_CLOSURE_VALUATION_UNAVAILABLE, DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE } from "../../measured-execution/valuation-admission";
import {
  ExitRouteObservationCoverageSchema,
  ExitRouteObservationSchema,
  MAX_DEX_EXIT_ROUTE_OBSERVATIONS,
  type ExitRouteObservation,
  type ExitRouteObservationCoverage,
} from "@shared/types/exit-route";
import { classifyDexPlaceholderCoverage } from "../deployment-census-coverage";
import {
  buildDexScoreDetailsJson,
  selectStillFreshDexRouteSetHold,
} from "../persistence";
import {
  makeDexRouteHoldFixture as makeLegacyRouteHoldFixture,
  makeP4ScoreResult,
} from "../../__tests__/dex-liquidity-persistence.test-support";
import type { DexMeasuredExecutionPublicProfile, DexMeasuredExecutionTarget } from "@shared/types/measured-execution";
import {
  selectDexRouteObservationPools,
  computeStablecoinScores,
  publishStablecoinScoreTargets,
  selectDexRouteObservations,
} from "../scoring";
import type { PoolEntry, SourcePoolGraph } from "../types";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { CURVE_R3_METAPOOL_POLICIES, CURVE_USD1_METAPOOL_POLICY } from "@shared/lib/curve-composite-policies";
import { buildCurveCompositeMeasuredExecutionTarget } from "../../measured-execution/curve-composite";
import { buildPoolFingerprint, initSourcePoolGraph } from "../pool-helpers";

function encodeCurrentRouteSet(detail: object): string {
  return JSON.stringify({ exitRouteAdmissionPolicyVersion: 1, ...detail });
}

function makeDexRouteHoldFixture() {
  const fixture = makeLegacyRouteHoldFixture();
  return { ...fixture, previousRaw: encodeCurrentRouteSet(JSON.parse(fixture.previousRaw)) };
}

function makeGoldRouteCarryFixture(capacityUsd = 62_875) {
  const { candidate, observation, coverage } = makeDexRouteHoldFixture();
  const close = Date.parse("2026-11-13T22:00Z") / 1000;
  const decision = close + 1_200;
  const previous = {
    ...observation("base-gold", capacityUsd, close - 600, { chain: "base", commonModeKeys: ["chain:base", "protocol:pancakeswap"] }),
    evidenceKind: "measured-executable-depth" as const,
    output: { kind: "tracked-stablecoin" as const, trackedAssetIds: ["paxg-paxos"] },
  };
  candidate.exitRouteObservations = [observation("current-ethereum", 1_000, decision)];
  const hold = () => selectStillFreshDexRouteSetHold(candidate, JSON.stringify({
    exitRouteObservations: [previous], exitRouteObservationCoverage: coverage,
  }), decision, undefined, { stablecoinId: "usdc-circle", rejectedAssetIds: new Set(["paxg-paxos"]) });
  return { previous, close, decision, hold, observation, candidate };
}

describe("P4 route observation persistence envelope", () => {
  it("preserves the legacy score-component object when route fields are absent", () => {
    expect(JSON.parse(buildDexScoreDetailsJson(makeP4ScoreResult()))).toEqual({
      tvlDepth: 10,
      volumeActivity: 20,
      poolQuality: 30,
      durability: 40,
      pairDiversity: 50,
    });
  });

  it("records the producer NR reason beside the score components", () => {
    const result = Object.assign(makeP4ScoreResult(), {
      score: null,
      liquidityScoreUnavailableReason: "activity-stale" as const,
    });
    expect(JSON.parse(buildDexScoreDetailsJson(result))).toMatchObject({
      tvlDepth: 10,
      liquidityScoreUnavailableReason: "activity-stale",
    });
  });

  it("adds observations without replacing legacy score component keys", () => {
    const result = Object.assign(makeP4ScoreResult(), {
      exitRouteObservations: [
        {
          routeId: "dex:usdc:cg-tickers:coinbase",
          routeFamily: "dex-orderbook" as const,
          scope: { kind: "venue" as const, venue: "coinbase", protocol: "coinbase" },
          requestedNotionalUsd: 1_000_000,
          settlementHorizonSec: 300,
          maxCostBps: 200,
          executableUsd: 500_000,
          completionRatio: 0.5,
          output: { kind: "fiat" as const, currency: "USD" },
          evidenceKind: "direct-orderbook-depth" as const,
          confidence: "medium" as const,
          scoreEligible: false,
          observedAt: 1_720_000_000,
          freshnessSeconds: 0,
          commonModeKeys: ["protocol:coinbase", "fiat:usd"],
          capacityCurve: [
            {
              requestedNotionalUsd: 1_000_000,
              maxCostBps: 200,
              executableUsd: 500_000,
              completionRatio: 0.5,
            },
          ],
        },
      ],
      exitRouteObservationCoverage: {
        status: "populated" as const,
        capabilityMatrixVersion: "p4a.1",
        retainedPoolCount: 1,
        observationCount: 1,
        scoreEligibleObservationCount: 0,
        unsupportedPoolCount: 0,
        evidenceCounts: { "direct-orderbook-depth": 1 },
        unsupportedReasons: {},
      },
    });

    expect(JSON.parse(buildDexScoreDetailsJson(result))).toMatchObject({
      tvlDepth: 10,
      pairDiversity: 50,
      exitRouteObservations: [{ routeId: "dex:usdc:cg-tickers:coinbase" }],
      exitRouteObservationCoverage: {
        status: "populated",
        observationCount: 1,
      },
    });
  });

  it("preserves original Solidly evidence through persistence and a hold without extending its clock", () => {
    const { candidate, previousObservation, coverage, nowSec } = makeDexRouteHoldFixture();
    const originalClock = nowSec - 120;
    const previous = {
      ...previousObservation, scoreEligible: false, observedAt: originalClock, freshnessSeconds: 180,
      ammExecutionEvidence: {
        sourceGenerationId: "dex-liquidity-scoring-stage:original", blockNumber: 52199671,
        blockHash: `0x${"a".repeat(64)}`, blockTimestamp: originalClock,
        inputReference: { priceUsd: 1, sourceId: "coingecko", observedAt: originalClock - 60 },
        outputReference: { priceUsd: 1, sourceId: "coingecko", observedAt: originalClock - 60 },
      },
    };
    const persisted = buildDexScoreDetailsJson(Object.assign(makeP4ScoreResult(), {
      exitRouteObservations: [previous], exitRouteObservationCoverage: coverage,
    }));
    const held = selectStillFreshDexRouteSetHold(candidate, persisted, nowSec);
    expect(held?.observations[0]).toMatchObject(previous);
    expect(ExitRouteObservationSchema.parse(JSON.parse(persisted).exitRouteObservations[0]).ammExecutionEvidence)
      .toEqual(previous.ammExecutionEvidence);
    expect(selectStillFreshDexRouteSetHold(candidate, persisted, originalClock + 3601)).toBeNull();
  });


  it("preserves a still-fresh route set for one asset after unconfirmed capacity churn", () => {
    const { candidate, previousRaw, nowSec, previousObservation, coverage } = makeDexRouteHoldFixture();

    expect(
      selectStillFreshDexRouteSetHold(candidate, previousRaw, nowSec),
    ).toMatchObject({
      observations: [{ routeId: "dex:usdt:curve:deep" }],
      previousBestCapacityUsd: 24_600_000,
      candidateBestCapacityUsd: 1_000,
    });
    expect(selectStillFreshDexRouteSetHold(candidate, encodeCurrentRouteSet({
      exitRouteObservations: [{ ...previousObservation, scope: { kind: "chain-contract", chain: "ethereum",
        protocol: "fluid", contractOrPoolId: "ethereum:fluid" } }], exitRouteObservationCoverage: coverage,
    }), nowSec)).toBeNull();
    expect(selectStillFreshDexRouteSetHold({ ...candidate, effectiveDepth: { coverage: "partial",
      amountUsd: 1_000, pausedPoolCount: 0, unknownPoolCount: 1 } }, previousRaw, nowSec)).toBeNull();
    expect(
      selectStillFreshDexRouteSetHold(
        candidate,
        encodeCurrentRouteSet({
          exitRouteObservations: [{
            ...previousObservation,
            observedAt: nowSec - 3_601,
          }],
          exitRouteObservationCoverage: coverage,
        }),
        nowSec,
      ),
    ).toBeNull();
  });

  it("does not retain falling capacity when route identities are unchanged", () => {
    const { candidate, previousObservation, previousRaw, nowSec } = makeDexRouteHoldFixture();
    candidate.exitRouteObservations[0].routeId = previousObservation.routeId;
    expect(selectStillFreshDexRouteSetHold(candidate, previousRaw, nowSec)).toBeNull();
  });

  it.each([
    ["legacy-curve", "incompatible-curve-route-policy"],
    ["legacy-measured", "incompatible-measured-route-policy"],
    ["unrelated-closure", "held"],
  ] as const)(
    "does not restore an ineligible former best route over a nonempty candidate (%s)",
    (mode, decision) => {
      const { candidate, previousObservation, coverage, nowSec } = makeDexRouteHoldFixture();
      const previous = mode === "legacy-curve" ? previousObservation : {
        ...previousObservation,
        evidenceKind: "measured-executable-depth" as const,
        adapterProfileId: "uniswap-v3-quoter-v2",
        scope: { ...previousObservation.scope, protocol: "uniswap-v3" },
        output: { kind: "tracked-stablecoin" as const, trackedAssetIds: ["eurc-circle"] },
      };
      const detail = { exitRouteObservations: [previous], exitRouteObservationCoverage: coverage };
      const raw = mode.startsWith("legacy-") ? JSON.stringify(detail) : encodeCurrentRouteSet(detail);
      const decisions: string[] = [];
      const held = selectStillFreshDexRouteSetHold(candidate, raw, nowSec, (reason) => decisions.push(reason), {
        stablecoinId: "usdc-circle",
        rejectedAssetIds: new Set(["tgbp-token"]),
      });
      expect(held !== null).toBe(decision === "held");
      expect(decisions).toEqual([decision]);
    },
  );

  it.each([
    ["eurc-circle", "usdc-circle", "2026-11-13T21:40Z", "2026-11-15T19:00Z", "2026-11-15T22:01Z"],
    ["usdc-circle", "paxg-paxos", "2026-11-18T21:00Z", "2026-11-18T22:16Z", "2026-11-18T23:16Z"],
  ] as const)("holds a missing measured route with its original clock only through its closure (%s/%s)", (input, output, last, closed, reopened) => {
    const { candidate, previousObservation, coverage } = makeDexRouteHoldFixture();
    const previous = { ...previousObservation, observedAt: Date.parse(last) / 1000,
      evidenceKind: "measured-executable-depth", scope: { ...previousObservation.scope, protocol: "uniswap-v3" },
      output: { kind: "tracked-stablecoin", trackedAssetIds: [output] } };
    const details = { exitRouteObservations: [previous], exitRouteObservationCoverage: coverage };
    candidate.exitRouteObservations = [];
    const affected = input === "usdc-circle" ? output : input;
    const valuation = { stablecoinId: input, rejectedAssetIds: new Set<string>([affected]) };
    if (previous.scope.kind !== "chain-contract") throw new Error("expected a measured pool");
    const poolKey = canonicalExitRouteScopedKey(previous.scope.chain, previous.scope.contractOrPoolId);
    const rejectedQuoteHistory = { stablecoinId: input, rejectedAssetIds: new Set<string>(),
      poolReasons: new Map([[poolKey, DEX_MEASURED_CLOSURE_VALUATION_UNAVAILABLE]]) };
    const closedAt = Date.parse(closed) / 1000;
    const reopenedAt = Date.parse(reopened) / 1000;
    const hold = (raw: string, evidence: Parameters<typeof selectStillFreshDexRouteSetHold>[4] = valuation, at = closedAt) =>
      selectStillFreshDexRouteSetHold(candidate, raw, at, undefined, evidence);
    for (const raw of [encodeCurrentRouteSet(details), JSON.stringify(details)]) {
      expect(hold(raw)?.observations).toEqual([previous]);
      expect(hold(raw, rejectedQuoteHistory)?.observations).toEqual([previous]);
      for (const r of ["token-reference-price-mismatch", "pool-revert"]) expect(hold(raw, { ...valuation, poolReasons: new Map([[poolKey, r]]) })).toBeNull();
      expect(hold(raw, { ...valuation, rejectedAssetIds: new Set(["tgbp-token"]) })).toBeNull();
      expect(hold(raw, valuation, reopenedAt)).toBeNull();
    }
    for (const policy of [null, 0, 2, "1"]) {
      expect(hold(JSON.stringify({ ...details, exitRouteAdmissionPolicyVersion: policy }))).toBeNull();
    }
    const expiredBeforeClosure = encodeCurrentRouteSet({ ...details,
      exitRouteObservations: [{ ...previous, observedAt: previous.observedAt - 86_400 }] });
    expect(hold(expiredBeforeClosure)).toBeNull();
  });

  it.each([false, true])("does not restore a valuation-rejected CJPY pool over a surviving route (closed=%s)", (closed) => {
    const { candidate, observation, coverage } = makeDexRouteHoldFixture();
    const close = Date.parse("2026-11-27T22:00:00Z") / 1000;
    const now = close + (closed ? 960 : -300);
    const pool = "0xca546ae6c3b2bb9fba2b6e5eeb0881097cece5b0";
    const prior = {
      ...observation("crvusd-cjpy", 100_000, close - 600),
      adapterProfileId: "curve-cryptoswap-get-dy-v1",
      scope: { kind: "chain-contract", chain: "ethereum", protocol: "curve", contractOrPoolId: pool },
      evidenceKind: "measured-executable-depth",
      output: { kind: "tracked-stablecoin", trackedAssetIds: ["cjpy-yamato"] },
    };
    candidate.exitRouteObservations = [observation("crvusd-usdc", 1_000, now)];
    const raw = encodeCurrentRouteSet({ exitRouteObservations: [prior], exitRouteObservationCoverage: coverage });
    const valuation = { stablecoinId: "crvusd-curve", rejectedAssetIds: new Set(closed ? ["cjpy-yamato"] : []) };
    // Even without an explicit pool reason, a reviewed Curve fiat route is never carried from prior snapshots.
    expect(selectStillFreshDexRouteSetHold(candidate, raw, now, undefined, valuation)).toBeNull();
    expect(selectStillFreshDexRouteSetHold(candidate, raw, now, undefined, {
      ...valuation, poolReasons: new Map([[`ethereum:${pool}`, DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE]]),
    })).toBeNull();
  });

  it("keeps the current admitted Curve fiat observation and updates coverage when holding another collapsed route", () => {
    const { candidate, observation, coverage } = makeDexRouteHoldFixture();
    const now = Date.parse("2026-11-27T18:00:00Z") / 1000;
    const pool = "0xca546ae6c3b2bb9fba2b6e5eeb0881097cece5b0";
    const priorOther = observation("crvusd-usdc", 5_000_000, now - 600);
    const fiatFields = {
      adapterProfileId: "curve-cryptoswap-get-dy-v1",
      scope: { kind: "chain-contract" as const, chain: "ethereum", protocol: "curve", contractOrPoolId: pool },
      evidenceKind: "measured-executable-depth" as const,
      output: { kind: "tracked-stablecoin" as const, trackedAssetIds: ["cjpy-yamato"] },
    };
    const staleFiat = { ...observation("crvusd-cjpy", 100_000, now - 190 * 60), ...fiatFields };
    const currentFiat = { ...observation("crvusd-cjpy", 1_000, now), ...fiatFields };
    const raw = encodeCurrentRouteSet({
      exitRouteObservations: [priorOther, staleFiat],
      exitRouteObservationCoverage: {
        ...coverage, retainedPoolCount: 2, scoreEligibleCapabilityPoolCount: 2,
        observationCount: 2, scoreEligibleObservationCount: 2, scoreEligiblePoolCount: 2,
        evidenceCounts: { "reserve-based-amm-simulation": 1, "measured-executable-depth": 1 },
      },
    });
    candidate.exitRouteObservations = [currentFiat];
    const heldWithCurrentFiat = selectStillFreshDexRouteSetHold(candidate, raw, now);
    expect(heldWithCurrentFiat?.observations).toEqual([priorOther, currentFiat]);
    expect(heldWithCurrentFiat?.coverage).toMatchObject({ observationCount: 2, scoreEligibleObservationCount: 2, scoreEligiblePoolCount: 2 });
    expect(ExitRouteObservationCoverageSchema.safeParse(heldWithCurrentFiat?.coverage).success).toBe(true);

    // If the Curve fiat route dropped, hold only the non-fiat route and update coverage counts.
    candidate.exitRouteObservations = [observation("crvusd-tiny", 1_000, now)];
    const heldWithoutFiat = selectStillFreshDexRouteSetHold(candidate, raw, now);
    expect(heldWithoutFiat?.observations).toEqual([priorOther]);
    expect(heldWithoutFiat?.coverage).toMatchObject({
      observationCount: 1, scoreEligibleObservationCount: 1, scoreEligiblePoolCount: 1,
      evidenceCounts: { "reserve-based-amm-simulation": 1 },
    });
    expect(ExitRouteObservationCoverageSchema.safeParse(heldWithoutFiat?.coverage).success).toBe(true);

    // Decline the hold when a newly admitted Curve fiat route was absent from previous (preserves denominator & packing).
    const priorOnlyOther = encodeCurrentRouteSet({
      exitRouteObservations: [priorOther],
      exitRouteObservationCoverage: { ...coverage, retainedPoolCount: 2, scoreEligibleCapabilityPoolCount: 2 },
    });
    candidate.exitRouteObservations = [currentFiat];
    const reasons: string[] = [];
    expect(selectStillFreshDexRouteSetHold(candidate, priorOnlyOther, now, (reason) => reasons.push(reason))).toBeNull();
    expect(reasons).toEqual(["newly-admitted-fiat-route"]);
  });

  it("keeps current routes ahead of individually eligible closure carries and counts the published observations", () => {
    const { candidate, observation, coverage } = makeDexRouteHoldFixture();
    const friday = Date.parse("2026-11-13T21:50Z") / 1000;
    const saturday = Date.parse("2026-11-14T12:00Z") / 1000;
    const current = Array.from({ length: MAX_DEX_EXIT_ROUTE_OBSERVATIONS - 1 },
      (_, i) => observation(`usdc-usdt-${i}`, 1_000, saturday, {
        chain: `chain-${i % 3}`, commonModeKeys: [`chain:${i % 3}`, `protocol:${i % 4}`],
      }));
    const missing = {
      ...observation("usdc-paxg", 62_875, friday),
      evidenceKind: "measured-executable-depth" as const,
      output: { kind: "tracked-stablecoin" as const, trackedAssetIds: ["paxg-paxos"] },
    };
    const expired = { ...missing, routeId: "usdc-paxg-expired", observationHistory: {
      completeProducerCycleCount: 2, successfulObservationCount: 2, consecutiveSuccessCount: 2,
      observationWindowStartedAt: friday - 600, observationWindowEndedAt: friday, latestOperationalFailureAt: null,
      conservativeStatistic: "pointwise-minimum" as const, conservativeCapacityCurve: missing.capacityCurve,
    } };
    candidate.exitRouteObservations = current;
    candidate.exitRouteObservationCoverage = {
      ...coverage, retainedPoolCount: 27, scoreEligibleCapabilityPoolCount: 26, scoreEligiblePoolCount: 23,
      observationCount: 23, scoreEligibleObservationCount: 23, evidenceCounts: { "reserve-based-amm-simulation": 23 }, unsupportedPoolCount: 3,
      unsupportedReasons: { "quote-missing": 3 },
    };
    const raw = encodeCurrentRouteSet({
      exitRouteObservations: [expired, { ...current[0], observedAt: friday }, observation("other", 200_000, friday), missing],
      exitRouteObservationCoverage: coverage,
    });
    const valuation = { stablecoinId: "usdc-circle", rejectedAssetIds: new Set(["paxg-paxos"]) };
    const held = selectStillFreshDexRouteSetHold(candidate, raw, saturday, undefined, valuation);
    expect(held?.observations).toEqual([...current, missing]);
    expect(held?.coverage).toEqual({
      ...candidate.exitRouteObservationCoverage, observationCount: 24, scoreEligibleObservationCount: 24,
      evidenceCounts: { "reserve-based-amm-simulation": 23, "measured-executable-depth": 1 },
    });

    candidate.exitRouteObservations = [...current, observation("new", 25_000_000, saturday)];
    expect(selectStillFreshDexRouteSetHold(candidate, raw, saturday, undefined, valuation)).toBeNull();

    const classification = classifyDexPlaceholderCoverage({ deployments: [], outcomeRows: [], nowSec: saturday });
    candidate.exitRouteObservations = [];
    candidate.exitRouteObservationCoverage = classification.coverage;
    const carried = selectStillFreshDexRouteSetHold(candidate, raw, saturday, undefined, valuation);
    expect(carried?.observations).toEqual([missing]);
    const persisted = {
      ...candidate, exitRouteObservations: carried!.observations, exitRouteObservationCoverage: carried!.coverage,
    };
    const details = JSON.parse(buildDexScoreDetailsJson(persisted, { classification, generationId: "saturday", publishedAtSec: saturday }));
    const publishedCoverage = ExitRouteObservationCoverageSchema.parse(details.exitRouteObservationCoverage);
    expect(publishedCoverage).toMatchObject({ retainedPoolCount: 0, observationCount: 1, evidenceCounts: { "measured-executable-depth": 1 } });
    expect(publishedCoverage.scoreEligiblePoolCount).toBe(0);
    expect(details.dexDeploymentCensus.generationId).toBe("saturday");

    // On the Friday after Thanksgiving, 18:00 UTC is in budget at the metal close but too old at the FX close.
    const earlyClose = encodeCurrentRouteSet({ exitRouteObservationCoverage: coverage, exitRouteObservations: [
      { ...missing, observedAt: Date.parse("2026-11-27T18:00Z") / 1000 },
    ] });
    const afterBothClosures = Date.parse("2026-11-28T12:00Z") / 1000;
    expect(selectStillFreshDexRouteSetHold(candidate, earlyClose, afterBothClosures, undefined, valuation)).not.toBeNull();
    expect(selectStillFreshDexRouteSetHold(candidate, earlyClose, afterBothClosures, undefined, {
      stablecoinId: "eurc-circle", rejectedAssetIds: new Set(["paxg-paxos", "eurc-circle"]),
    })).toBeNull();
  });

  it("carries a gold quote only inside the inclusive window ending at the close", () => {
    const { candidate, previous, close, decision, hold } = makeGoldRouteCarryFixture(150_000);
    const budget = getDexMeasuredExecutionFreshnessMaxSec();
    for (const [offset, admitted] of [[-budget - 1, false], [-budget, true], [0, true], [1, false]] as const) {
      previous.observedAt = close + offset;
      expect(hold() !== null).toBe(admitted);
    }
    // A second rejection on a tagged row must not re-enable the whole-set capacity hold.
    previous.observedAt = close + 120;
    if (previous.scope.kind !== "chain-contract") throw new Error("expected a measured pool");
    const poolKey = canonicalExitRouteScopedKey(previous.scope.chain, previous.scope.contractOrPoolId);
    const raw = encodeCurrentRouteSet({ exitRouteObservations: [previous], exitRouteObservationCoverage: candidate.exitRouteObservationCoverage });
    expect(selectStillFreshDexRouteSetHold(candidate, raw, decision, undefined, {
      stablecoinId: "usdc-circle", rejectedAssetIds: new Set(["paxg-paxos"]), poolReasons: new Map([[poolKey, "target-missing"]]),
    })).toBeNull();
  });

  it("keeps a failed current pool uncovered when an unrelated pre-close pool is carried", () => {
    const { candidate, hold } = makeGoldRouteCarryFixture();
    Object.assign(candidate.exitRouteObservationCoverage, {
      retainedPoolCount: 2, scoreEligibleCapabilityPoolCount: 2, unsupportedPoolCount: 1,
      unsupportedReasons: { "quote-failed": 1 },
    });
    const held = hold();
    expect(held?.coverage).toMatchObject({
      observationCount: 2, scoreEligibleObservationCount: 2, scoreEligiblePoolCount: 1,
      scoreEligibleCapabilityPoolCount: 2, unsupportedReasons: { "quote-failed": 1 },
    });
    expect(isDexExitRouteCoverageComplete(held?.coverage)).toBe(false);
  });

  it("applies the selector's concentration bounds after reserving every current route", () => {
    const { candidate, previous, decision, observation, hold } = makeGoldRouteCarryFixture();
    const adapterProfileId = "uniswap-v3-quoter-v2";
    Object.assign(previous, { adapterProfileId });
    for (const [key, limit] of [["protocol:pancakeswap", 7], ["chain:base", 14], ["adapter", 7]] as const) {
      candidate.exitRouteObservations = Array.from({ length: limit }, (_, i) => ({
        ...observation(`fresh-${i}`, 1_000, decision, { commonModeKeys: key === "adapter" ? [] : [key] }),
        ...(key === "adapter" ? { adapterProfileId } : {}),
      }));
      expect(hold()).toBeNull();
      candidate.exitRouteObservations.pop();
      expect(hold()?.observations).toEqual([...candidate.exitRouteObservations, previous]);
    }
  });

  it("fails closed for unavailable or invalid previous sets and empty candidates", () => {
    const { candidate, previousRaw, nowSec } = makeDexRouteHoldFixture();
    for (const raw of [null, "{", "[]", JSON.stringify({
      ...JSON.parse(previousRaw), exitRouteObservations: [{ routeId: "invalid" }],
    }), JSON.stringify({ ...JSON.parse(previousRaw), exitRouteObservations: [] })]) {
      expect(selectStillFreshDexRouteSetHold(candidate, raw, nowSec)).toBeNull();
    }
    candidate.exitRouteObservations = [];
    expect(selectStillFreshDexRouteSetHold(candidate, previousRaw, nowSec)).toBeNull();
  });

  it("admits the exact freshness boundary but rejects expired or future observations", () => {
    const { candidate, previousObservation, coverage, nowSec } = makeDexRouteHoldFixture();
    for (const [age, held] of [[3_600, true], [3_601, false], [-1, false]] as const) {
      const raw = encodeCurrentRouteSet({
        exitRouteObservations: [{ ...previousObservation, observedAt: nowSec - age }],
        exitRouteObservationCoverage: coverage,
      });
      expect(selectStillFreshDexRouteSetHold(candidate, raw, nowSec) !== null).toBe(held);
    }
  });

  it("requires minimum prior capacity and includes exactly half candidate capacity", () => {
    const { observation, candidate, coverage, nowSec } = makeDexRouteHoldFixture();
    for (const [prior, next, held] of [
      [99_999, 1_000, false], [100_000, 50_000, true], [100_000, 50_001, false],
    ] as const) {
      const raw = encodeCurrentRouteSet({
        exitRouteObservations: [observation("old", prior, nowSec)],
        exitRouteObservationCoverage: coverage,
      });
      candidate.exitRouteObservations = [observation("new", next, nowSec)];
      expect(selectStillFreshDexRouteSetHold(candidate, raw, nowSec) !== null).toBe(held);
    }
  });

  it("uses only the 25M/200bps curve point rather than headline capacity", () => {
    const { candidate, previousObservation, coverage, nowSec } = makeDexRouteHoldFixture();
    previousObservation.executableUsd = 1;
    candidate.exitRouteObservations[0].executableUsd = 25_000_000;
    const raw = () => encodeCurrentRouteSet({
      exitRouteObservations: [previousObservation],
      exitRouteObservationCoverage: coverage,
    });
    expect(selectStillFreshDexRouteSetHold(candidate, raw(), nowSec)).toMatchObject({
      previousBestCapacityUsd: 24_600_000, candidateBestCapacityUsd: 1_000,
    });
    previousObservation.capacityCurve[0].maxCostBps = 100;
    expect(selectStillFreshDexRouteSetHold(candidate, raw(), nowSec)).toBeNull();
    previousObservation.capacityCurve[0].maxCostBps = 200;
    previousObservation.capacityCurve[0].requestedNotionalUsd = 1_000_000;
    expect(selectStillFreshDexRouteSetHold(candidate, raw(), nowSec)).toBeNull();
  });
});

function pool(index: number): PoolEntry {
  return {
    poolId: `ethereum:0x${index.toString(16).padStart(40, "0")}`,
    project: "uniswap-v4",
    chain: "Ethereum",
    tvlUsd: 1_000_000 + index,
    symbol: `TOKEN-${index}`,
    volumeUsd1d: 1_000_000 + index,
    poolType: "generic",
    source: "dl",
  };
}

function exactExecutionModel(): NonNullable<NonNullable<PoolEntry["extra"]>["ammExecutionModel"]> {
  return {
    source: "uniswap-v2",
    invariant: "constant-product",
    trackedTokenIndex: 0,
    feeRate: 0.003,
    tokens: [
      {
        address: "0x0000000000000000000000000000000000000011",
        symbol: "USDC",
        decimals: 6,
        balance: 500_000,
        referencePriceUsd: 1,
        referencePriceSource: "tracked-market",
        trackedAssetId: "usdc-circle",
      },
      {
        address: "0x0000000000000000000000000000000000000012",
        symbol: "USDT",
        decimals: 6,
        balance: 500_000,
        referencePriceUsd: 1,
        referencePriceSource: "tracked-market",
        trackedAssetId: "usdt-tether",
      },
    ],
  };
}

describe("DEX route observation selection", () => {
  it("keeps measured route evidence in the private candidate set without changing the current pool list", () => {
    const current = Array.from({ length: MAX_DEX_EXIT_ROUTE_OBSERVATIONS }, (_, index) => pool(index));
    const retained = pool(99);
    retained.extra = {
      measuredExecution: {
        targetId: "retained-target",
      } as DexMeasuredExecutionPublicProfile,
      measuredExecutionPhysicalPoolId: retained.poolId,
    };

    const selected = selectDexRouteObservationPools(current, [retained]);

    expect(selected).toHaveLength(MAX_DEX_EXIT_ROUTE_OBSERVATIONS + 1);
    expect(selected[0]?.poolId).toBe(retained.poolId);
    expect(current).toHaveLength(MAX_DEX_EXIT_ROUTE_OBSERVATIONS);
    expect(current).not.toContain(retained);
  });

  it("carries generic and exact pools into stress-capacity evaluation before the public bound", () => {
    const generic = Array.from({ length: MAX_DEX_EXIT_ROUTE_OBSERVATIONS + 5 }, (_, index) => {
      const candidate = pool(index);
      candidate.tvlUsd = 100_000_000 - index;
      return candidate;
    });
    const exact = pool(99);
    exact.tvlUsd = 10_000;
    exact.extra = {
      ammExecutionModel: exactExecutionModel(),
    };

    const selected = selectDexRouteObservationPools([...generic, exact], []);

    expect(selected).toHaveLength(generic.length + 1);
    expect(selected[0]).toBe(exact);
    expect(selected).toContain(generic[MAX_DEX_EXIT_ROUTE_OBSERVATIONS + 4]);
  });

  it("ranks current exact evidence ahead of interrupted evidence without pre-capping candidates", () => {
    const interrupted = Array.from({ length: MAX_DEX_EXIT_ROUTE_OBSERVATIONS }, (_, index) => {
      const candidate = pool(index);
      candidate.extra = {
        measuredExecution: {
          targetId: `interrupted-target-${index}`,
          observationHistory: {
            completeProducerCycleCount: 3,
            successfulObservationCount: 2,
            consecutiveSuccessCount: 0,
            observationWindowStartedAt: 1_000,
            observationWindowEndedAt: 4_600,
            latestOperationalFailureAt: 4_600,
            conservativeStatistic: "pointwise-minimum",
            conservativeCapacityCurve: [100_000, 1_000_000, 10_000_000, 25_000_000].map(
              (requestedNotionalUsd) => ({
                requestedNotionalUsd,
                maxCostBps: 200,
                executableUsd: requestedNotionalUsd,
                completionRatio: 1,
              }),
            ),
          },
        } as DexMeasuredExecutionPublicProfile,
      };
      return candidate;
    });
    const exact = pool(99);
    exact.tvlUsd = 10_000;
    exact.extra = {
      ammExecutionModel: exactExecutionModel(),
    };

    const selected = selectDexRouteObservationPools([...interrupted, exact], []);

    expect(selected).toHaveLength(MAX_DEX_EXIT_ROUTE_OBSERVATIONS + 1);
    expect(selected[0]).toBe(exact);
    expect(selected).toEqual(expect.arrayContaining(interrupted));
  });

  it("deduplicates by physical pool and keeps measured evidence ahead of current exact evidence", () => {
    const current = pool(1);
    current.extra = {
      ammExecutionModel: exactExecutionModel(),
    };
    const retained = {
      ...pool(2),
      extra: {
        measuredExecution: {
          targetId: "retained-target",
        } as DexMeasuredExecutionPublicProfile,
        measuredExecutionPhysicalPoolId: current.poolId,
      },
    } satisfies PoolEntry;

    const selected = selectDexRouteObservationPools([current], [retained]);

    expect(selected).toHaveLength(1);
    expect(selected[0]).toBe(retained);
  });

  it("ranks an atomic multi-direction measured packet as one physical pool before observation packing", () => {
    const current = Array.from({ length: MAX_DEX_EXIT_ROUTE_OBSERVATIONS }, (_, index) => pool(index));
    const measured = pool(99);
    measured.extra = {
      measuredExecutions: [
        { targetId: "curve-3pool-usdt-dai" },
        { targetId: "curve-3pool-usdt-usdc" },
      ] as DexMeasuredExecutionPublicProfile[],
      measuredExecutionPhysicalPoolId: measured.poolId,
    };

    const selected = selectDexRouteObservationPools(current, [measured]);

    expect(selected).toHaveLength(MAX_DEX_EXIT_ROUTE_OBSERVATIONS + 1);
    expect(selected[0]).toBe(measured);
    expect(selected.filter((candidate) => candidate.poolId === measured.poolId)).toHaveLength(1);
  });

  it("preserves case-sensitive non-EVM physical pool identities", () => {
    const upper = pool(1);
    upper.chain = "Solana";
    upper.poolId = "solana:AbCdEf123";
    const lower = pool(2);
    lower.chain = "Solana";
    lower.poolId = "solana:abcdef123";

    const selected = selectDexRouteObservationPools([upper, lower], []);

    expect(selected).toHaveLength(2);
    expect(selected).toEqual(expect.arrayContaining([upper, lower]));
  });

});

describe("dex-liquidity route evidence selection", () => {
  const fixtures = createLatestSchemaFixtureTracker();
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    fixtures.closeAll();
  });

  const SCORING_CLOCK_SEC = 1_800_000_000;

  interface RouteScoreView {
    exitRouteObservations?: ExitRouteObservation[];
    exitRouteObservationCoverage?: ExitRouteObservationCoverage;
  }

  function routePoolId(route: ExitRouteObservation) {
    return route.scope.kind === "chain-contract" ? route.scope.contractOrPoolId : undefined;
  }

  function ammToken(
    address: string,
    symbol: string,
    decimals: number,
    balance: number,
    trackedAssetId?: string,
    weight?: number,
  ) {
    return {
      address, symbol, decimals, balance, referencePriceUsd: 1,
      referencePriceSource: "tracked-market" as const,
      ...(trackedAssetId ? { trackedAssetId } : {}),
      ...(weight !== undefined ? { weight } : {}),
    };
  }

  function curveExecutionModel(
    tracked = { symbol: "USDC", decimals: 6, id: "usdc-circle" },
    output = { symbol: "USDT", decimals: 6, id: "usdt-tether" },
  ) {
    return {
      source: "curve" as const, invariant: "stableswap" as const, trackedTokenIndex: 0, feeRate: 0.0004, amplification: 200,
      tokens: [
        ammToken("0x0000000000000000000000000000000000000011", tracked.symbol, tracked.decimals, 50_000, tracked.id),
        ammToken("0x0000000000000000000000000000000000000012", output.symbol, output.decimals, 50_000, output.id),
      ],
    };
  }

  function withReadings<T extends PoolEntry>(pools: T[], ageSec = 60): T[] {
    for (const pool of pools) {
      pool.volumeReading = {
        volume24hUsd: pool.volumeUsd1d,
        volume7dUsd: pool.volumeUsd7d ?? null,
        observedAtSec: SCORING_CLOCK_SEC - ageSec,
      };
    }
    return pools;
  }

  function poolEntry(overrides: Partial<PoolEntry> = {}): PoolEntry {
    return {
      poolId: "ethereum:0xabc", project: "curve", chain: "Ethereum", tvlUsd: 100_000,
      symbol: "USDC-USDT", volumeUsd1d: 20_000, poolType: "curve-stableswap", source: "dl",
      ...overrides,
    };
  }

  function graphFor(id: string, symbol: string, pools: PoolEntry[]): [string, SourcePoolGraph] {
    const graph = initSourcePoolGraph(id, symbol);
    graph.pools = pools;
    return [id, graph];
  }

  function scoreOne(
    id: string,
    symbol: string,
    pools: PoolEntry[],
    opts: {
      db?: D1Database;
      caps?: Map<string, number>;
      nowSec?: number;
      targets?: Map<string, DexMeasuredExecutionTarget>;
    } = {},
  ) {
    return computeStablecoinScores(
      opts.db ?? fixtures.open().db,
      new Map([graphFor(id, symbol, pools)]),
      opts.caps ?? new Map(),
      undefined,
      opts.nowSec,
      opts.targets ? new Map() : undefined,
      undefined,
      opts.targets,
    );
  }

  function makeMeasuredTarget(overrides: Partial<DexMeasuredExecutionTarget> = {}): DexMeasuredExecutionTarget {
    const addrIn = "0x2222222222222222222222222222222222222222";
    const addrOut = "0x3333333333333333333333333333333333333333";
    return {
      schemaVersion: "dex-measured-target-v1",
      targetId: "normalized-aerodrome-slipstream-target",
      stablecoinId: "usdc-circle",
      adapterProfileId: "aerodrome-slipstream-quoter-v2",
      protocol: "aerodrome-slipstream",
      chain: "base",
      poolId: "base:0x1111111111111111111111111111111111111111",
      poolTokenAddresses: [addrIn, addrOut],
      tokenIn: { address: addrIn, symbol: "USDC", decimals: 6, referencePriceUsd: 1, trackedAssetId: "usdc-circle" },
      tokenOut: { address: addrOut, symbol: "USDbC", decimals: 6, referencePriceUsd: 1 },
      tickSpacing: 1,
      retainedTvlUsd: 250_000,
      retainedPoolPriceUsd: 1,
      capturedAt: 1_700_000_000,
      ...overrides,
    };
  }

  it("keeps paused Balancer pools only in the P4 capability denominator", async () => {
    const result = await scoreOne("usdc-circle", "USDC", [
      poolEntry({
        poolId: "ethereum:0xpaused-balancer", project: "balancer-v3", chain: "ethereum", tvlUsd: 10_000_000,
        symbol: "USDC / USDT", volumeUsd1d: 100_000, volumeUsd7d: 700_000, poolType: "balancer-stable", source: "gecko_terminal",
        extra: { executionCapabilityGate: { family: "balancer-amm", reason: "paused-or-swap-disabled" } },
      }),
      poolEntry({
        poolId: "ethereum:0xrate-bearing-balancer", project: "balancer-v3", chain: "ethereum", tvlUsd: 150_000,
        symbol: "USDC / waUSDT", volumeUsd1d: 10_000, volumeUsd7d: 70_000, poolType: "balancer-stable", source: "gecko_terminal",
        extra: { executionCapabilityGate: { family: "balancer-amm", reason: "rate-bearing-inputs" } },
      }),
    ], { caps: new Map([["balancer", 150_000]]) });

    const coverage = (result.scores.get("usdc-circle") as RouteScoreView | undefined)?.exitRouteObservationCoverage;
    expect(coverage).toMatchObject({
      retainedPoolCount: 2, scoreEligibleCapabilityPoolCount: 2, unsupportedPoolCount: 2,
      unsupportedReasons: {
        "executionCapabilityGate:balancer-amm:paused-or-swap-disabled": 1,
        "executionCapabilityGate:balancer-amm:rate-bearing-inputs": 1,
      },
    });
    const scored = result.scoredMetrics.get("usdc-circle")!;
    expect(scored).toMatchObject({ totalTvlUsd: 150_000, poolCount: 1 });
    expect(scored.topPools).toHaveLength(1);
    expect(scored.topPools[0]).toMatchObject({ poolId: "ethereum:0xrate-bearing-balancer", tvlUsd: 150_000 });
    expect(result.retainedPoolsByStablecoin.get("usdc-circle")).toHaveLength(1);
    expect(result.globalAgg).toMatchObject({ totalTvl: 150_000, poolCount: 1, protocolTvl: { balancer: 150_000 } });
    expect(result.diagnostics.protocolTvlQuarantine).toMatchObject({ poolCount: 0, tvlUsd: 0 });
  });

  it("does not let shallow measured routes evict the highest-capacity exact fallback", () => {
    const route = (args: {
      id: string; protocol: string; chain: string; capacity: number;
      evidenceKind: ExitRouteObservation["evidenceKind"]; adapterProfileId?: string;
    }): ExitRouteObservation => ({
      routeId: args.id, routeFamily: "dex-amm",
      scope: { kind: "chain-contract", chain: args.chain, contractOrPoolId: args.id, protocol: args.protocol },
      requestedNotionalUsd: 1_000_000, settlementHorizonSec: 300, maxCostBps: 200,
      executableUsd: args.capacity, completionRatio: Math.min(1, args.capacity / 1_000_000),
      output: { kind: "tracked-stablecoin", trackedAssetIds: ["usdc-circle"] },
      evidenceKind: args.evidenceKind, ...(args.adapterProfileId ? { adapterProfileId: args.adapterProfileId } : {}),
      confidence: "high", scoreEligible: true, observedAt: 1_800_000_000, freshnessSeconds: 0,
      commonModeKeys: [`pool:${args.chain}:${args.id}`, `chain:${args.chain.toLowerCase()}`, `protocol:${args.protocol}`],
      capacityCurve: [{ requestedNotionalUsd: 25_000_000, maxCostBps: 200, executableUsd: args.capacity, completionRatio: args.capacity / 25_000_000 }],
    });
    const selected = selectDexRouteObservations([
      ...Array.from({ length: 10 }, (_, i) => route({
        id: `thinswap-${i}`, protocol: "thinswap", chain: "Polygon", capacity: 1_000,
        evidenceKind: "measured-executable-depth", adapterProfileId: "thinswap-v2-router-v1",
      })),
      route({ id: "curve-deep", protocol: "curve", chain: "Ethereum", capacity: 24_600_000, evidenceKind: "reserve-based-amm-simulation" }),
      route({ id: "pancake-independent", protocol: "pancakeswap", chain: "BSC", capacity: 7_750_000, evidenceKind: "measured-executable-depth", adapterProfileId: "pancake-v3-quoter-v2" }),
    ]);

    expect(selected.observations[0]?.routeId).toBe("curve-deep");
    expect(selected.observations.map((o) => o.routeId)).toContain("pancake-independent");
    expect(selected.bestIncludedCapacityUsd).toBe(24_600_000);
    expect(selected.bestOmittedCapacityUsd).toBe(1_000);
    expect(selected.observations.filter((o) => o.adapterProfileId === "thinswap-v2-router-v1")).toHaveLength(7);
  });

  it("selects exact route evidence below the display top ten without changing the visible pool list", async () => {
    const originalPools = Array.from({ length: 12 }, (_, i) => poolEntry({
      poolId: `ethereum:pool-${i}`, tvlUsd: 100_000 - i, volumeUsd1d: 20_000 - i, volumeUsd7d: 70_000,
      extra: {
        balanceRatio: 0.99,
        balanceDetails: [{ symbol: "USDC", balancePct: 50, isTracked: true }],
        measurement: { tvlMeasured: true, balanceMeasured: true },
        ...(i === 10 ? { ammExecutionModel: curveExecutionModel() } : {}),
        measuredExecutionTarget: undefined,
        measuredExecutionProfile: {} as NonNullable<PoolEntry["extra"]>["measuredExecutionProfile"],
        measuredExecutionPhysicalPoolId: `pool-${i}`,
        measuredExecutionDiagnostic: { adapterProfileId: "test-adapter", targetId: `target-${i}` },
      },
    }));

    const result = await scoreOne("usdc-circle", "USDC", originalPools);
    const retainedPools = result.retainedPoolsByStablecoin.get("usdc-circle") ?? [];
    const routeResult = result.scores.get("usdc-circle") as RouteScoreView | undefined;

    expect(retainedPools).toHaveLength(12);
    expect(result.scoredMetrics.get("usdc-circle")!.topPools.map((p) => p.poolId)).toEqual(
      Array.from({ length: 10 }, (_, i) => `ethereum:pool-${i}`),
    );
    expect(routeResult?.exitRouteObservations).toContainEqual(expect.objectContaining({
      scope: expect.objectContaining({ contractOrPoolId: "ethereum:pool-10" }),
      evidenceKind: "reserve-based-amm-simulation", scoreEligible: true,
    }));
    expect(routeResult?.exitRouteObservationCoverage).toMatchObject({
      retainedPoolCount: 12, scoreEligiblePoolCount: 1, scoreEligibleCapabilityPoolCount: 1,
    });
    retainedPools.forEach((pool, i) => {
      expect(pool).toBe(originalPools[i]);
      expect(pool.extra).toMatchObject({
        balanceRatio: 0.99, balanceDetails: [{ symbol: "USDC", balancePct: 50, isTracked: true }],
        measurement: { tvlMeasured: true, balanceMeasured: true },
      });
      for (const prop of ["measuredExecutionTarget", "measuredExecutionProfile", "measuredExecutionPhysicalPoolId", "measuredExecutionDiagnostic"]) {
        expect(pool.extra).not.toHaveProperty(prop);
      }
    });
  });

  it("keeps exact AMM evidence scoreable when its measured target rotates out", async () => {
    const nowSec = 1_700_000_000;
    vi.spyOn(Date, "now").mockReturnValue(nowSec * 1000);
    const result = await scoreOne("usdc-circle", "USDC", [poolEntry({
      poolId: "ethereum:0x0000000000000000000000000000000000000010", project: "pancakeswap",
      tvlUsd: 2_000_000, volumeUsd1d: 100_000, volumeUsd7d: 700_000, poolType: "pancakeswap-v3-1bp",
      extra: {
        ammExecutionModel: {
          source: "uniswap-v2", invariant: "constant-product", trackedTokenIndex: 0, feeRate: 0.003,
          capture: { blockNumber: 18_500_000, blockHash: `0x${"ab".repeat(32)}`, blockTimestamp: nowSec - 30, sourceGenerationId: "rotated-target-exact-amm" },
          tokens: [
            ammToken("0x0000000000000000000000000000000000000011", "USDC", 6, 1_000_000, "usdc-circle"),
            ammToken("0x0000000000000000000000000000000000000012", "USDT", 6, 1_000_000, "usdt-tether"),
          ],
        },
        executionCapabilityGate: { family: "measured-execution", reason: "target-unresolved" },
      },
    })]);
    const routeResult = result.scores.get("usdc-circle") as RouteScoreView | undefined;
    expect(routeResult?.exitRouteObservations).toContainEqual(expect.objectContaining({
      evidenceKind: "reserve-based-amm-simulation", scoreEligible: true,
    }));
    expect(routeResult?.exitRouteObservationCoverage).toMatchObject({
      scoreEligiblePoolCount: 1, scoreEligibleCapabilityPoolCount: 1, unsupportedReasons: {},
    });
  });

  it("moves a plain-NG admission diagnostic into cron diagnostics and off every scored pool", async () => {
    const nowSec = 1_700_000_000;
    vi.spyOn(Date, "now").mockReturnValue(nowSec * 1000);
    const diagnostic = {
      stablecoinId: "usdc-circle", chain: "ethereum",
      poolId: "ethereum:0x0000000000000000000000000000000000000020",
      poolAddress: "0x0000000000000000000000000000000000000020",
      sourcePriceSpreadRatio: 1.03,
    };
    const result = await scoreOne("usdc-circle", "USDC", [poolEntry({
      poolId: diagnostic.poolId, tvlUsd: 2_000_000, volumeUsd1d: 100_000, volumeUsd7d: 700_000,
      extra: {
        ammExecutionModel: {
          ...curveExecutionModel(),
          capture: { blockNumber: 18_500_000, blockHash: `0x${"cd".repeat(32)}`, blockTimestamp: nowSec - 30, sourceGenerationId: "plain-ng-admission" },
        },
        measurement: { balanceMeasured: true },
        curveStableswapPlainAdmissionDiagnostic: diagnostic,
      },
    })]);

    expect(result.diagnostics.curveStableswapPlainAdmissions).toEqual([diagnostic]);
    expect(result.diagnostics.curveStableswapPlainAdmissionsOmitted).toBe(0);
    const retained = result.retainedPoolsByStablecoin.get("usdc-circle") ?? [];
    expect(retained.length).toBeGreaterThan(0);
    expect(retained.some((p) => p.extra?.curveStableswapPlainAdmissionDiagnostic !== undefined)).toBe(false);
    expect(JSON.stringify([...result.scoredMetrics.values()])).not.toContain("curveStableswapPlainAdmissionDiagnostic");
  });

  it("leaves retained Solana and Tron pools ungated as shaped evidence after the native-lane removal", async () => {
    const result = await scoreOne("usdt-tether", "USDT", [
      poolEntry({ poolId: "TFGDbUyP8xez44C76fin3bn3Ss6jugoUwJ", project: "sunswap-v2", chain: "Tron", tvlUsd: 92_000_000, symbol: "USDT-WTRX", volumeUsd1d: 700_000, volumeUsd7d: 4_900_000, poolType: "sunswap-v2" }),
      poolEntry({ poolId: "solana:Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE", project: "orca", chain: "Solana", tvlUsd: 5_000_000, symbol: "USDT-USDC", volumeUsd1d: 400_000, volumeUsd7d: 2_800_000, poolType: "orca-whirlpool", source: "direct_api" }),
    ], { nowSec: 1_752_560_000 });
    const retained = result.retainedPoolsByStablecoin.get("usdt-tether") ?? [];
    const routeResult = result.scores.get("usdt-tether") as RouteScoreView | undefined;

    expect(retained).toHaveLength(2);
    for (const p of retained) expect(p.extra?.executionCapabilityGate).toBeUndefined();
    expect(routeResult?.exitRouteObservationCoverage?.unsupportedReasons).toMatchObject({
      "nonExecutableEvidence:defillama-pool-shaped": 1, "nonExecutableEvidence:direct-api-amm-shaped": 1,
    });
  });

  it("fails coverage closed when reviewed route capabilities overflow the bounded payload", async () => {
    const result = await scoreOne("usdc-circle", "USDC", Array.from({ length: 11 }, (_, i) => poolEntry({
      poolId: `ethereum:exact-pool-${i}`, tvlUsd: 100_000 - i, volumeUsd1d: 20_000 - i, volumeUsd7d: 140_000 - i,
      extra: { ammExecutionModel: curveExecutionModel() },
    })));
    const routeResult = result.scores.get("usdc-circle") as RouteScoreView | undefined;

    expect(result.scoredMetrics.get("usdc-circle")!.topPools.map((p) => p.poolId)).toEqual(
      Array.from({ length: 10 }, (_, i) => `ethereum:exact-pool-${i}`),
    );
    expect(routeResult?.exitRouteObservations?.map(routePoolId)).toEqual([
      "ethereum:exact-pool-0", "ethereum:exact-pool-1", "ethereum:exact-pool-10",
      "ethereum:exact-pool-2", "ethereum:exact-pool-3", "ethereum:exact-pool-4", "ethereum:exact-pool-5",
    ]);
    expect(routeResult?.exitRouteObservationCoverage).toMatchObject({
      retainedPoolCount: 11, observationCount: 7, scoreEligibleObservationCount: 7,
      scoreEligiblePoolCount: 7, scoreEligibleCapabilityPoolCount: 11,
      unsupportedPoolCount: 4, unsupportedReasons: { routeObservationPayloadOverflow: 4 },
    });
  });

  it("packs DAI-shaped multi-output routes so every selected physical pool is emitted", async () => {
    const result = await scoreOne("dai-makerdao", "DAI", [
      ...Array.from({ length: 3 }, (_, i) => poolEntry({
        poolId: `ethereum:dai-balancer-three-token-${i}`, project: "balancer", tvlUsd: 300_000 - i,
        symbol: "DAI-USDC-USDT", volumeUsd1d: 30_000 - i, volumeUsd7d: 210_000 - i, poolType: "balancer-weighted", source: "direct_api",
        extra: {
          ammExecutionModel: {
            source: "balancer", invariant: "weighted-constant-mean", trackedTokenIndex: 0, feeRate: 0.001,
            tokens: [
              ammToken("0x0000000000000000000000000000000000000011", "DAI", 18, 100_000, "dai-makerdao", 0.34),
              ammToken("0x0000000000000000000000000000000000000012", "USDC", 6, 100_000, "usdc-circle", 0.33),
              ammToken("0x0000000000000000000000000000000000000013", "USDT", 6, 100_000, "usdt-tether", 0.33),
            ],
          },
        },
      })),
      ...Array.from({ length: 7 }, (_, i) => poolEntry({
        poolId: `ethereum:dai-curve-pool-${i}`, tvlUsd: 100_000 - i, symbol: "DAI-USDC",
        volumeUsd1d: 20_000 - i, volumeUsd7d: 140_000 - i,
        extra: { ammExecutionModel: curveExecutionModel({ symbol: "DAI", decimals: 18, id: "dai-makerdao" }, { symbol: "USDC", decimals: 6, id: "usdc-circle" }) },
      })),
    ]);
    const routeResult = result.scores.get("dai-makerdao") as RouteScoreView | undefined;

    expect(routeResult?.exitRouteObservations).toHaveLength(13);
    expect(routeResult?.exitRouteObservations?.map(routePoolId)).toEqual([
      ...Array.from({ length: 3 }, (_, i) => [`ethereum:dai-balancer-three-token-${i}`, `ethereum:dai-balancer-three-token-${i}`]).flat(),
      ...Array.from({ length: 7 }, (_, i) => `ethereum:dai-curve-pool-${i}`),
    ]);
    expect(routeResult?.exitRouteObservations?.slice(0, 2).map((o) => o.output.trackedAssetIds)).toEqual([["usdc-circle"], ["usdt-tether"]]);
    expect(routeResult?.exitRouteObservationCoverage).toMatchObject({
      retainedPoolCount: 10, observationCount: 13, scoreEligibleObservationCount: 13,
      scoreEligiblePoolCount: 10, scoreEligibleCapabilityPoolCount: 10, unsupportedPoolCount: 0,
    });
  });

  it("keeps pool coverage complete when clipping only extra outputs from represented pools", async () => {
    const result = await scoreOne("usdc-circle", "USDC", Array.from({ length: 2 }, (_, pi) => poolEntry({
      poolId: `ethereum:balancer-eight-token-${pi}`, project: "balancer", tvlUsd: 400_000 - pi,
      symbol: "USDC-MULTI", volumeUsd1d: 30_000 - pi, volumeUsd7d: 210_000 - pi, poolType: "balancer-weighted", source: "direct_api",
      extra: {
        ammExecutionModel: {
          source: "balancer", invariant: "weighted-constant-mean", trackedTokenIndex: 0, feeRate: 0.001,
          tokens: Array.from({ length: 8 }, (_, ti) => ammToken(
            `0x${(pi * 16 + ti + 1).toString(16).padStart(40, "0")}`,
            ti === 0 ? "USDC" : `TOKEN-${pi}-${ti}`, 18, 50_000, ti === 0 ? "usdc-circle" : undefined, 0.125,
          )),
        },
      },
    })));
    const routeResult = result.scores.get("usdc-circle") as RouteScoreView | undefined;

    expect(routeResult?.exitRouteObservations).toHaveLength(7);
    expect(routeResult?.exitRouteObservationCoverage).toMatchObject({
      retainedPoolCount: 2, observationCount: 7, scoreEligibleObservationCount: 7,
      scoreEligiblePoolCount: 2, scoreEligibleCapabilityPoolCount: 2, unsupportedPoolCount: 0,
    });
    expect(routeResult?.exitRouteObservationCoverage?.unsupportedReasons).not.toHaveProperty("routeObservationPayloadOverflow");
  });

  it("publishes normalized Aerodrome Slipstream rows into the shadow target inventory", async () => {
    const target = makeMeasuredTarget();
    const slipstreamTargets = new Map([[`usdc-circle|${target.poolId}`, target]]);
    const result = await scoreOne("usdc-circle", "USDC", [poolEntry({
      poolId: target.poolId, project: "aerodrome", chain: "Base", tvlUsd: 250_000,
      symbol: "USDC / USDbC", volumeUsd1d: 25_000, volumeUsd7d: 175_000, poolType: "aerodrome-slipstream-1bp", source: "direct_api",
    })], { nowSec: 1_700_000_100, targets: slipstreamTargets });

    expect(result.diagnostics.measuredExecution.inventoryTargetCount).toBe(1);
    expect(slipstreamTargets).toHaveLength(0);
  });

  it.each([
    ["LUSD four-token", CURVE_R3_METAPOOL_POLICIES.find((p) => p.stablecoinId === "lusd-liquity")!],
    ["MUSD three-token", CURVE_R3_METAPOOL_POLICIES.find((p) => p.stablecoinId === "meusd-mezo")!],
    ["USD1 three-token", CURVE_USD1_METAPOOL_POLICY],
    ["depegged msUSD", CURVE_R3_METAPOOL_POLICIES.find((p) => p.stablecoinId === "msusd-metronome")!],
  ] as const)("publishes the ordered %s underlying target only to shadow", async (_label, policy) => {
    const { sqlite, db } = fixtures.open();
    const referencePrice = policy.stablecoinId === "msusd-metronome" ? 0.883 : 1;
    const target = buildCurveCompositeMeasuredExecutionTarget({
      curveData: {
        poolAddress: policy.poolAddress, registryId: policy.expectedRegistryId, isMetaPool: true,
        basePoolAddress: policy.metapool.basePoolAddress,
        poolCoins: policy.poolTokens.map((t, i) => ({ ...t, usdPrice: i === 0 ? referencePrice : 1.02, isBasePoolLpToken: i === 1 })),
        underlyingCoins: policy.executionTokens.map((t, i) => ({ ...t, usdPrice: i === 0 ? referencePrice : 1 })),
      },
      chain: policy.chain, stablecoinId: policy.stablecoinId,
      chainAddressToId: new Map(policy.executionTokens.filter((t) => t.trackedAssetId).map((t) => [`${policy.chain}:${t.address}`, t.trackedAssetId!])),
      stablecoinPriceById: new Map([[policy.stablecoinId, referencePrice], ["usdc-circle", 0.999]]),
      retainedTvlUsd: 2_000_000, capturedAt: SCORING_CLOCK_SEC,
    });
    expect(target).not.toBeNull();
    const result = await scoreOne(policy.stablecoinId, policy.executionTokens[0]!.symbol, withReadings([poolEntry({
      poolId: target!.poolId, chain: policy.chain, symbol: policy.poolTokens.map((t) => t.symbol).join("-"),
      tvlUsd: 2_000_000, volumeUsd1d: 1_000, extra: { measuredExecutionTarget: target! },
    })]), { db, nowSec: SCORING_CLOCK_SEC });

    expect(result.measuredTargetInventory.active).toHaveLength(0);
    expect(result.measuredTargetInventory.shadow).toHaveLength(1);
    expect(result.measuredTargetInventory.shadow[0]!.poolTokenAddresses).toEqual(policy.executionTokens.map((t) => t.address));
    expect(result.measuredTargetInventory.shadow[0]!.tokenIn.referencePriceUsd).toBe(referencePrice);
    expect(result.measuredTargetInventory.shadow[0]!.tokenOut.referencePriceUsd).toBe(0.999);
    await publishStablecoinScoreTargets(db, result.measuredTargetInventory, result.diagnostics, SCORING_CLOCK_SEC);
    expect(result.diagnostics.measuredExecution.shadowTargetPublication).toMatchObject({ status: "published", rowCount: 1 });
    expect(sqlite.prepare("SELECT COALESCE(SUM(record_count), 0) AS count FROM dex_measured_execution_target_cohorts").get()?.count).toBe(1);
  });

  it("publishes target-only BSC Uniswap V3 rows without admitting them to active scoring", async () => {
    const { sqlite, db } = fixtures.open();
    const usdt = "0x55d398326f99059ff775485246999027b3197955";
    const usd1 = "0x8d0d000ee44948fc98c9b98a4fa4921476f08b0d";
    const target = makeMeasuredTarget({
      targetId: "bsc-uniswap-v3-shadow-target", stablecoinId: "usdt-tether",
      adapterProfileId: "uniswap-v3-quoter-v2", protocol: "uniswap-v3", chain: "bsc",
      poolId: "bsc:0xf150d29d92e7460a1531cbc9d1abeab33d6998e4",
      poolTokenAddresses: [usdt, usd1],
      tokenIn: { address: usdt, symbol: "USDT", decimals: 18, referencePriceUsd: 1, trackedAssetId: "usdt-tether" },
      tokenOut: { address: usd1, symbol: "USD1", decimals: 18, referencePriceUsd: 1, trackedAssetId: "usd1-world-liberty-financial" },
      tickSpacing: undefined, feePips: 100, retainedTvlUsd: 2_000_000,
    });
    const shadowTargets = new Map([[`usdt-tether|${target.poolId}`, target]]);

    const result = await computeStablecoinScores(db, new Map(), new Map(), undefined, 1_700_000_100, new Map(), undefined, shadowTargets);
    expect(result.diagnostics.measuredExecution.shadowTargetPublication).toEqual({
      status: "skipped", reason: "liquidity-candidate-not-published",
    });
    expect(sqlite.prepare("SELECT COALESCE(SUM(record_count), 0) AS count FROM dex_measured_execution_target_cohorts").get()?.count).toBe(0);
    expect(result.measuredTargetInventory.shadow).toHaveLength(1);
    await publishStablecoinScoreTargets(db, result.measuredTargetInventory, result.diagnostics, 1_700_000_100);
    expect(result.measuredTargetInventory.shadow).toHaveLength(0);
    expect(result.diagnostics.measuredExecution).toMatchObject({
      inventoryTargetCount: 0, shadowInventoryTargetCount: 1,
      targetPublication: { status: "skipped", reason: "no-score-eligible-targets" },
      shadowTargetPublication: { status: "published", rowCount: 1 },
    });
    expect(shadowTargets).toHaveLength(0);
  });

  it("joins a DeFiLlama Slipstream fingerprint to the unique exact target inside the TVL window", async () => {
    const capturedAt = Date.parse("2026-07-27T16:40:00Z") / 1000;
    const cadc = "0x043eb4b75d0805c43d7c834902e335621983cf03";
    const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
    const mkTarget = (poolId: string, retainedTvlUsd: number, tickSpacing: number) => makeMeasuredTarget({
      targetId: `target:${poolId}`, stablecoinId: "cadc-cad-coin", poolId, poolTokenAddresses: [cadc, usdc],
      tokenIn: { address: cadc, symbol: "CADC", decimals: 18, referencePriceUsd: 0.711, trackedAssetId: "cadc-cad-coin" },
      tokenOut: { address: usdc, symbol: "USDC", decimals: 6, referencePriceUsd: 1, trackedAssetId: "usdc-circle" },
      tickSpacing, retainedTvlUsd, retainedPoolPriceUsd: 0.711, capturedAt,
    });
    const primary = mkTarget("base:0x09da4832d34bebbb55783340d5bede7a70f5c48e", 156_900, 10);
    const dustSibling = mkTarget("base:0xd12f263309f05d70d88d264ad0210d7c4d1cb54a", 1.13, 1);
    const slipstreamTargets = new Map([[`cadc-cad-coin|${primary.poolId}`, primary], [`cadc-cad-coin|${dustSibling.poolId}`, dustSibling]]);

    const result = await scoreOne("cadc-cad-coin", "CADC", [poolEntry({
      poolId: "base:defillama:cadc-usdc", candidateFingerprint: buildPoolFingerprint("base", "aerodrome", [cadc, usdc])!,
      project: "aerodrome", chain: "Base", tvlUsd: 157_000, symbol: "CADC-USDC", volumeUsd1d: 31_000, volumeUsd7d: 217_000,
      poolType: "aerodrome-slipstream-5bp",
    })], { nowSec: capturedAt + 100, targets: slipstreamTargets });

    expect(result.diagnostics.measuredExecution.inventoryTargetCount).toBe(1);
    expect(slipstreamTargets).toHaveLength(0);
  });

  it("does not misattribute an unsupported Pancake pool family to the V3 adapter", async () => {
    const result = await scoreOne("cadc-cad-coin", "CADC", [poolEntry({
      poolId: "base:0x31a98819f70438b162c6f9a6d342e9e84f84c825c0348dac23b9fbcb9d282139",
      project: "pancakeswap", chain: "Base", tvlUsd: 10_327, symbol: "CADC / USDC",
      volumeUsd1d: 8, volumeUsd7d: 56, poolType: "cg-amm", source: "cg_onchain",
    })]);
    expect(result.retainedPoolsByStablecoin.get("cadc-cad-coin")?.[0]?.extra?.executionCapabilityGate).toBeUndefined();
    expect(result.diagnostics.measuredExecution.inventoryTargetCount).toBe(0);
  });
});
