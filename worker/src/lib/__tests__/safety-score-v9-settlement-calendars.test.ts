import { describe, expect, it } from "vitest";
import type { RedemptionBackstopEntry, RedemptionBusinessDayTerms } from "@shared/types/redemption";
import type { ReportCardsFixedInput } from "../report-cards-fixed-input";
import { buildSafetyScoreV9RetainedRedemptionRoutes, buildSafetyScoreV9RouteReviews } from "../safety-score-v9/extension-routes";
import { rebuildFixed } from "./safety-score-v9-fact-set.test-support";
import { makeSupplyFullRedemption } from "./redemption-backstops-store.test-support";
import { withRedemptionBackstopConfig } from "./safety-score-v9-extension-routes.test-support";
import { resolveReviewedRedemptionSettlementDelay } from "@shared/lib/redemption-backstop-configs/settlement";
import { getRedemptionBackstopConfig, resolveReviewedRedemptionSettlement } from "@shared/lib/redemption-backstops";
import { ReserveBoundedFactSchema, type V9ReserveBoundedFact } from "@shared/types/reserve-bounded-facts";
import rawBounds from "@shared/data/safety-score-v9/reserve-bound-facts-v1.json";
import { resolveV9ReserveFactorBounds } from "@shared/lib/safety-score-v9/reserve-bound-facts";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { exposure, knownStatus } from "@shared/lib/__tests__/safety-score-v9-backing.test-support";
import { makeV9Extension, makeV9FixedInput } from "../../test-helpers/v9-fixed-input";
import { buildSafetyScoreV9BaselineExtension } from "../safety-score-v9/extension";
import { compileSafetyScoreV9FactSetFromFixedInput } from "../safety-score-v9/fact-set";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { evaluateV9ReserveExposures } from "@shared/lib/safety-score-v9/backing";
import type { ReserveSlice } from "@shared/types/reserves";
import { resolveReviewedRouteSuspension } from "@shared/lib/redemption-route-suspension";
import { DEX_ROUTE_CAPABILITY_MATRIX_VERSION } from "@shared/lib/p4-exit-route-capability-policy";
import { computeDexDeploymentSupplyCoverage } from "../report-cards-snapshot-inputs";
import { buildSafetyScoreV9Candidate } from "../safety-score-v9/candidate";
import { V9AssetFactsV3Schema } from "@shared/types/safety-score-v9-facts";
import { computeLiveReserveConfigFingerprint } from "@shared/lib/live-reserve-adapters";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { buildRedemptionExitRouteObservation } from "../redemption-exit-route-observations";
import { buildRoutes } from "../safety-score-v9/fact-set-exit";
import { buildSupply } from "../safety-score-v9/fact-set-peg-supply";
import { reserveBackedRedemptionRouteMaxAgeSec } from "../safety-score-v9/redemption-route-freshness";
import { factBuilderContext } from "./safety-score-v9-fact-builders.test-support";

const clock = Date.parse("2026-10-05T12:00:00Z") / 1000;
const businessDayTerms: RedemptionBusinessDayTerms = {
  businessDays: 1, calendarId: "us-federal-reserve", cutoff: { time: "16:00", timezone: "America/New_York" },
  assurance: "binding-guarantee", conditional: false, conditions: [], startEvent: "Eligible received request",
};
const reviewed = { businessDayTerms, reviewedAt: "2026-10-04", docs: [{ label: "Binding settlement terms", url: "https://example.com/terms", supports: ["settlement" as const] }] };
function fixed(row: RedemptionBackstopEntry, clockSec = clock): ReportCardsFixedInput {
  return { clockSec, dexGenerationId: "dex-fixture", redemptionGenerationId: "redemption-fixture", dexLiqMap: {},
    redemptionBackstopMap: { [row.stablecoinId]: row }, pegDataById: {} } as unknown as ReportCardsFixedInput;
}

describe("business-calendar settlement consumers", () => {
  it.each([
    { time: "2026-10-05T12:00:00Z", admitted: false },
    { time: "2026-10-05T23:59:59Z", admitted: false },
    { time: "2026-10-06T00:00:00Z", admitted: true },
  ])("admits dated settlement and exact-route suspension only after the review day at $time", ({ time, admitted }) => {
    const now = Date.parse(time) / 1000;
    const scalar = { settlementModel: "immediate" as const, settlementDelaySec: 3600,
      reviewedAt: "2026-10-05",
      docs: [{ label: "Completed settlement", url: "https://example.com/terms", supports: ["settlement" as const] }] };
    const row = makeSupplyFullRedemption({ settlementModel: "days", settlementDelaySec: undefined });
    withRedemptionBackstopConfig(row.stablecoinId, {
      settlementModel: "days", v9RouteReviewTerms: scalar, routeStatus: "suspended",
      routeSuspension: { routeId: `redemption:${row.stablecoinId}:offchain-issuer`,
        channel: "Issuer redemption", suspendedAt: "2026-10-05", reviewer: "Chronology fixture",
        reviewedAt: "2026-10-05", reason: "Reviewed channel suspension",
        sources: [{ url: "https://example.com/status", quote: "This issuer channel is suspended." }] },
    }, (config) => {
      expect(resolveReviewedRedemptionSettlementDelay(scalar, now)).toBe(admitted ? 3600 : undefined);
      expect(resolveReviewedRedemptionSettlement(config, now)).toBe(admitted ? "immediate" : "days");
      expect(resolveReviewedRouteSuspension(config, config.routeSuspension!.routeId, now))
        .toBe(admitted ? config.routeSuspension : undefined);
      if (!admitted) expect(buildSafetyScoreV9RouteReviews(fixed(row, now), row.stablecoinId)[0])
        .toMatchObject({ settlementSlaSec: null, settlementHorizonSec: 14 * 86400 });
    });
  });

  it.each(["route-only", "processing-gap", "future", "stale"] as const)(
    "does not let a %s scalar review reuse the producer's persisted favorable SLA", (scenario) => {
      const scalar = { settlementModel: "days" as const, settlementDelaySec: 86400,
        reviewedAt: scenario === "future" ? "2026-10-06" : scenario === "stale" ? "2025-01-01" : "2026-10-05",
        docs: [{ label: "Exact endpoint terms", url: "https://example.com/terms",
          supports: scenario === "route-only" ? ["route" as const] : ["settlement" as const] }],
        ...(scenario === "processing-gap" ? { scoringDisposition: "bounded-terms-gap" as const,
          missingScoringFields: ["settlement" as const], rationale: "Processing starts after unbounded checks; completion is not bounded." } : {}),
      };
      const row = makeSupplyFullRedemption({ stablecoinId: "usdc-circle", settlementModel: "days", settlementDelaySec: 86400 });
      withRedemptionBackstopConfig(row.stablecoinId, { settlementModel: "days", v9RouteReviewTerms: scalar }, () => {
        expect(resolveReviewedRedemptionSettlementDelay(scalar, clock)).toBeUndefined();
        expect(buildSafetyScoreV9RouteReviews(fixed(row), row.stablecoinId)[0]).toMatchObject({
          settlementModel: "bounded-delay", settlementSlaSec: null, settlementHorizonSec: 14 * 86400,
        });
      });
    },
  );
  it("admits a current scalar for a sourced completed exact endpoint", () => {
    expect(resolveReviewedRedemptionSettlementDelay({
      settlementDelaySec: 259200, reviewedAt: "2026-10-04",
      docs: [{ label: "Funded claim after maturity", url: "https://example.com/funded-claim", supports: ["settlement"] }],
    }, clock)).toBe(259200);
  });
  it.each(["eutbl-spiko", "ustbl-spiko"])(
    "keeps %s issuer zero fee without inventing an unconditional cash-completion scalar", (assetId) => {
      const config = getRedemptionBackstopConfig(assetId)!;
      const row = makeSupplyFullRedemption({ stablecoinId: assetId, settlementModel: "same-day", settlementDelaySec: 86400, feeBps: 0 });
      const clockSec = Date.parse("2026-10-10T12:00:00Z") / 1000;
      expect(config.costModel).toMatchObject({ kind: "fee-bps", feeBps: 0 });
      expect(config.v9RouteReviewTerms!.missingScoringFields).toContain("settlement");
      expect(buildSafetyScoreV9RouteReviews(fixed(row, clockSec), assetId)[0]).toMatchObject({
        settlementModel: "bounded-delay", settlementSlaSec: null,
      });
    },
  );
  it("retains APY's reviewed funded-claim maturity rather than treating every queue as unbounded", () => {
    const assetId = "apyusd-apyx";
    const row = makeSupplyFullRedemption({ stablecoinId: assetId, routeFamily: "queue-redeem", settlementModel: "queued" });
    const clockSec = Date.parse("2026-10-10T12:00:00Z") / 1000;
    expect(buildSafetyScoreV9RouteReviews(fixed(row, clockSec), assetId)[0])
      .toMatchObject({ settlementModel: "queued", settlementSlaSec: 259200 });
  });
  it.each(["syusd-aegis", "avusd-avant", "savusd-avant", "hbusdt-hyperbeat", "usn-noon",
    "ustbl-spiko", "eutbl-spiko"])(
    "does not promote %s processing/cooldown/conditional terms into completed settlement", (assetId) => {
      const config = getRedemptionBackstopConfig(assetId)!;
      const row = makeSupplyFullRedemption({ stablecoinId: assetId, routeFamily: config.routeFamily,
        settlementModel: config.settlementModel });
      // Evaluate after the campaign's date-only October 9 reviews are admissible.
      expect(buildSafetyScoreV9RouteReviews(fixed(row, Date.parse("2026-10-10T12:00:00Z") / 1000), assetId)[0])
        .toMatchObject({ settlementSlaSec: null });
    },
  );
  it("distinguishes HBD's completed native HIVE bound from a processing-only cooldown", () => {
    const assetId = "hbd-hive";
    const config = getRedemptionBackstopConfig(assetId)!;
    const row = makeSupplyFullRedemption({ stablecoinId: assetId, routeFamily: config.routeFamily,
      settlementModel: config.settlementModel, outputAssetType: config.outputAssetType });
    const now = Date.parse("2026-10-21T12:00:00Z") / 1000;
    expect(buildSafetyScoreV9RouteReviews(fixed(row, now), assetId)[0])
      .toMatchObject({ settlementSlaSec: 302400 });
    withRedemptionBackstopConfig(assetId, { v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap", missingScoringFields: ["settlement"],
      reviewedAt: "2026-10-04",
      rationale: "Synthetic processing cooldown does not bound completed payout.",
      docs: [{ label: "Fixture processing terms", url: "https://issuer.example/processing", supports: ["settlement"] }],
    } }, () => {
      expect(buildSafetyScoreV9RouteReviews(fixed(row, now), assetId)[0])
        .toMatchObject({ settlementSlaSec: null });
    });
  });
  it("projects a current binding guarantee using its worst reviewed annual holiday walk", () => {
    const row = makeSupplyFullRedemption({ stablecoinId: "usdc-circle", settlementModel: "days", settlementDelaySec: undefined });
    withRedemptionBackstopConfig(row.stablecoinId, { settlementModel: "days", v9RouteReviewTerms: reviewed }, () => {
      expect(resolveReviewedRedemptionSettlementDelay(reviewed, clock)).toBe(5 * 86400 + 8 * 3600);
      expect(buildSafetyScoreV9RouteReviews(fixed(row), row.stablecoinId)[0]).toMatchObject({
        settlementModel: "bounded-delay", settlementSlaSec: 5 * 86400 + 8 * 3600, settlementHorizonSec: 5 * 86400 + 8 * 3600,
      });
      expect(row.settlementDelaySec).toBeUndefined();
    });
  });
  it.each(["target", "conditional", "coverage", "stale"] as const)("fails closed for %s terms without leaking a captured scalar SLA", (scenario) => {
    const row = makeSupplyFullRedemption({ stablecoinId: "usdc-circle", settlementModel: "days", settlementDelaySec: 86400 });
    const terms = { ...reviewed, businessDayTerms: {
      ...businessDayTerms,
      ...(scenario === "target" ? { assurance: "target" as const } : {}),
      ...(scenario === "conditional" ? { conditional: true, conditions: ["Bank/liquidation gate"] } : {}),
      ...(scenario === "coverage" ? { businessDays: 10 } : {}),
    } };
    const clockSec = scenario === "stale" ? Date.parse("2027-02-01T12:00:00Z") / 1000
      : scenario === "coverage" ? Date.parse("2026-12-30T12:00:00Z") / 1000 : clock;
    withRedemptionBackstopConfig(row.stablecoinId, { settlementModel: "days", v9RouteReviewTerms: terms }, () => {
      expect(buildSafetyScoreV9RouteReviews(fixed(row, clockSec), row.stablecoinId)[0]).toMatchObject({
        settlementModel: "bounded-delay", settlementSlaSec: null, settlementHorizonSec: 14 * 86400,
      });
    });
  });
  it("preserves BRLV's conservative fourteen-day horizon instead of substituting T+3", () => {
    const row = makeSupplyFullRedemption({ stablecoinId: "brlv-crown", settlementModel: "days", settlementDelaySec: undefined });
    expect(buildSafetyScoreV9RouteReviews(fixed(row), row.stablecoinId)[0]).toMatchObject({ settlementSlaSec: null, settlementHorizonSec: 14 * 86400 });
  });
  it("scores neither PATH's conditional treasury window nor its business-hours cash window", () => {
    for (const payload of rawBounds.assets["pathusd-bridge"]) {
      const fact = ReserveBoundedFactSchema.parse(payload);
      if (fact.scope.kind !== "exposure") throw new Error("Expected exposure scope");
      const row = { ...exposure({ key: fact.scope.exposureKey, weight: 1, assetClass: "treasury-bill" }), liquidityHorizon: "unknown" as const };
      const compiled: V9ReserveBoundedFact = { fact, status: knownStatus("evidence:conditional-terms"), sourceGenerationId: "fixture", freshnessMaxAgeSec: 86400, rejectionReason: null };
      const result = resolveV9ReserveFactorBounds(row, [compiled], V9_CANDIDATE_POLICY_V1.policy.semantic.backing, clock, { liquidity: 55, maturity: 48 });
      expect(result).toMatchObject({ liquidity: 55, liquidityCoveredShare: 0, liquidityCoveredQuality: null, evidenceRefIds: [], contradiction: false });
    }
  });
  it("compiles PATH's reviewed conditional windows without the prior cause/disposition quarantine or liquidity closure", () => {
    const assetId = "pathusd-bridge";
    const now = Date.parse("2026-10-06T12:00:00Z") / 1000;
    const rows: ReserveSlice[] = [
      { name: "Treasury", pct: 90, risk: "very-low", assetClass: "treasury-bill", liquidityHorizon: "unknown", sourceKey: "reserve:1c4dd3588a3d275a0d87b130" },
      { name: "Cash", pct: 10, risk: "very-low", assetClass: "cash", liquidityHorizon: "unknown", sourceKey: "reserve:ad8f3089c8d58cf408e0be9a" },
    ];
    const input = makeV9FixedInput({ assetId, clockSec: now, reserves: rows });
    const meta = { ...ACTIVE_META_BY_ID.get(assetId)!, mintAuthority: undefined, blacklistabilityReview: undefined };
    const extension = buildSafetyScoreV9BaselineExtension(input, { metaById: new Map([[assetId, meta]]) });
    const withBounds = compileSafetyScoreV9FactSetFromFixedInput(input, extension).assets[0]!;
    const withoutBounds = compileSafetyScoreV9FactSetFromFixedInput(input, {
      ...extension, assets: extension.assets.map((entry) => ({ ...entry, reserveBoundFacts: [] })),
    }).assets[0]!;
    expect(withBounds.gaps.some((gap) => gap.path.kind === "local-component" && gap.path.componentKey === "asset-compilation")).toBe(false);
    expect(withBounds.reserveBoundFacts).toHaveLength(2);
    expect(withBounds.reserveBoundFacts!.every((bound) => bound.status.observationState === "known" && bound.rejectionReason === null)).toBe(true);
    const liquidityGaps = withBounds.gaps.filter((gap) => gap.causeScope?.requiredDatum === "liquidityHorizon");
    expect(liquidityGaps).toHaveLength(2);
    expect(liquidityGaps.every((gap) => gap.causeProof?.cause === "U")).toBe(true);
    const before = evaluateV9ReserveExposures({ ...withoutBounds, resolvedUpstreamExposures: [], asOfSec: now }, V9_CANDIDATE_POLICY_V1);
    const after = evaluateV9ReserveExposures({ ...withBounds, resolvedUpstreamExposures: [], asOfSec: now }, V9_CANDIDATE_POLICY_V1);
    expect(after.score).toBe(before.score);
  });
  it("admits only a guaranteed calendar window in the reserve factor path, not a banking-hours target", () => {
    const payload = rawBounds.assets["pathusd-bridge"][0]!;
    const fact = ReserveBoundedFactSchema.parse({ ...payload, businessDayTerms });
    if (fact.scope.kind !== "exposure") throw new Error("Expected exposure scope");
    const row = { ...exposure({ key: fact.scope.exposureKey, weight: 1, assetClass: "treasury-bill" }), liquidityHorizon: "unknown" as const };
    const compiled: V9ReserveBoundedFact = { fact, status: knownStatus("evidence:guarantee"), sourceGenerationId: "fixture", freshnessMaxAgeSec: 86400, rejectionReason: null };
    const result = resolveV9ReserveFactorBounds(row, [compiled], V9_CANDIDATE_POLICY_V1.policy.semantic.backing, clock, { liquidity: 55, maturity: 48 });
    expect(result).toMatchObject({ liquidity: V9_CANDIDATE_POLICY_V1.policy.semantic.backing.reserve.liquidityQuality["seven-days"], liquidityCoveredShare: 1, evidenceRefIds: ["evidence:guarantee"] });
  });
});

const assetId = "usdc-circle";
const clockSec = Date.parse("2026-07-13T12:00:00Z") / 1000;
const publishedFeeSchedule = {
  reviewedAt: "2026-07-01", reviewer: "Exit terms regression fixture",
  docs: [{ label: "Binding maximum", url: "https://example.com/fees", supports: ["fees" as const] }],
  rationale: "The published protocol tariff binds every modelled withdrawal deduction at this maximum.",
};
function fixture(clock = clockSec) {
  const draft = makeV9FixedInput({ assetId, clockSec: clock });
  const row = makeSupplyFullRedemption({ stablecoinId: assetId, feeBps: null,
    feeConfidence: "formula", feeModelKind: "formula", updatedAt: clock });
  draft.redemptionBackstopMap = { [assetId]: row };
  draft.redemptionStale = false;
  draft.redemptionGenerationId = "redemption:published-terms-regression";
  draft.inputFreshness.redemptionBackstops = { updatedAt: clock, ageSeconds: 0, stale: false };
  const captured = buildSafetyScoreV9RetainedRedemptionRoutes(draft, assetId)[0]!.observation;
  row.capacityProfile = { ...row.capacityProfile!, exitRouteObservations: [{ ...captured,
    feeEvidence: "disclosed-unquantified", settlementBoundUnproven: true,
    executionCostBps: 0, capacityCurve: captured.capacityCurve?.map((point) => ({ ...point, executionCostBps: 0 })),
  }] };
  return rebuildFixed(draft);
}
function compile(fixed: ReportCardsFixedInput) {
  const extension = structuredClone(makeV9Extension({ assetId, clockSec: fixed.clockSec, registryFingerprint: fixed.registryFingerprint }));
  extension.assets[0]!.routeReviews = buildSafetyScoreV9RouteReviews(fixed, assetId);
  extension.assets[0]!.retainedRoutes = buildSafetyScoreV9RetainedRedemptionRoutes(fixed, assetId);
  return compileSafetyScoreV9FactSetFromFixedInput(fixed, extension).assets[0]!.exitRoutes.find((route) => route.lane === "redemption")!;
}

describe("published exit terms reach consumer factor statuses", () => {
  it("clears a superseded unknown fee without promoting an above-budget bound into capacity", () => {
    withRedemptionBackstopConfig(assetId, {
      costModel: { kind: "dynamic-or-unclear", confidence: "formula" },
      v9RouteCostTerms: { feeBpsMax: 1000, publishedFeeSchedule }, v9RouteReviewTerms: undefined,
    }, () => {
      const route = compile(fixture());
      expect(route).not.toHaveProperty("feeEvidence");
      expect(route.factorStatuses!.cost!.observationState).toBe("known");
      expect(route.capacityCurve.every((point) => point.executionCostBps === 1000 && point.executableUsd === 0)).toBe(true);
    });
  });
  it("keeps same-day/unadmitted review cost missing despite an old zero-fee capture", () => {
    withRedemptionBackstopConfig(assetId, {
      costModel: { kind: "dynamic-or-unclear", confidence: "formula" },
      v9RouteCostTerms: { feeBpsMax: 1000, publishedFeeSchedule: { ...publishedFeeSchedule, reviewedAt: "2026-07-13" } },
      v9RouteReviewTerms: undefined,
    }, () => {
      const route = compile(fixture());
      expect(route.feeEvidence).toBe("disclosed-unquantified");
      expect(route.factorStatuses!.cost!.observationState).toBe("missing");
    });
  });
  it("clears an old unproven-settlement marker only with a current completed-endpoint SLA", () => {
    const terms = { settlementModel: "days" as const, settlementDelaySec: 12 * 86400,
      reviewedAt: "2026-07-01", docs: [{ label: "Binding cash completion", url: "https://example.com/settlement", supports: ["settlement" as const] }] };
    withRedemptionBackstopConfig(assetId, { costModel: { kind: "fee-bps", feeBps: 10 },
      v9RouteCostTerms: undefined, v9RouteReviewTerms: terms }, () => {
      const route = compile(fixture());
      expect(route.settlementBoundUnproven).toBe(false);
      expect(route.settlementSlaSec).toBe(12 * 86400);
      expect(route.factorStatuses!.settlement!.observationState).toBe("known");
    });
  });
  it("admits EURI's eligible receipt-day calendar bound, not an initial unverified request", () => {
    const config = getRedemptionBackstopConfig("euri-banking-circle")!;
    expect(config.holderEligibility).toBe("verified-customer");
    expect(config.v9RouteReviewTerms!.businessDayTerms!.accessPrerequisites).toHaveLength(2);
    const afterReview = Date.parse("2026-10-11T00:00:00Z") / 1000;
    const maximum = resolveReviewedRedemptionSettlementDelay(config.v9RouteReviewTerms, afterReview);
    expect(maximum).toBeDefined();
    expect(maximum!).toBeGreaterThan(5 * 86400);
  });
});

const ethereum = { chain: "ethereum", address: "0x1111111111111111111111111111111111111111", decimals: 18 };
const base = { chain: "base", address: "0x2222222222222222222222222222222222222222", decimals: 18 };
const point = (current: number) => ({ current, circulatingPrevDay: current, circulatingPrevWeek: current, circulatingPrevMonth: current });

describe("exhaustive DEX exit census admission", () => {
  const nextAfter100 = 100.00000000000001;
  it.each([
    ["partial", 100], ["omitted-deployment", 100], ["omitted-deployment", nextAfter100], ["omitted-deployment", 100.0000005],
    ["unavailable-aggregate", 100], ["legacy-subtotal", 100], ["overlapping-raw", 100],
    ["complete", 100], ["complete", nextAfter100], ["verified-zero-deployment", 100], ["stale-empty", 100],
  ] as const)(
    "requires aggregate-reconciled deployment coverage before global empty exit: %s at %s USD", (scenario, total) => {
      const complete = scenario === "complete" || scenario === "verified-zero-deployment";
      const chainCirculating = { ethereum: point(scenario === "partial" || scenario === "legacy-subtotal" ? 60 : scenario === "overlapping-raw" ? 120 : 100),
        ...(scenario === "verified-zero-deployment" ? { base: point(0) } : {}) };
      const draft = makeV9FixedInput({ aggregateCirculating: { peggedUSD: total }, chainSupplyByChain: chainCirculating,
        dexOverrides: { exitRouteObservations: [], exitRouteObservationCoverage: {
          status: "populated", capabilityMatrixVersion: DEX_ROUTE_CAPABILITY_MATRIX_VERSION,
          retainedPoolCount: 0, observationCount: 0, scoreEligibleObservationCount: 0,
          scoreEligiblePoolCount: 0, unsupportedPoolCount: 0, evidenceCounts: {}, unsupportedReasons: {},
        } } });
      if (scenario === "unavailable-aggregate") draft.aggregateCirculatingById.alpha!.circulating = {};
      if (scenario === "stale-empty") {
        const updatedAt = draft.clockSec - 5_000;
        draft.dexLiqMap.alpha!.updatedAt = updatedAt;
        draft.dexGenerationId = `dex-liquidity-${updatedAt}`;
        draft.inputFreshness.dexLiquidity = {
          ...draft.inputFreshness.dexLiquidity, updatedAt, ageSeconds: draft.clockSec - updatedAt,
        };
      }
      const coverage = computeDexDeploymentSupplyCoverage({
        circulating: draft.aggregateCirculatingById.alpha!.circulating, chainCirculating,
        contracts: scenario === "complete" || scenario === "stale-empty" || scenario === "unavailable-aggregate" ? [ethereum] : [ethereum, base],
      }, [{ chain: ethereum.chain, contractAddress: ethereum.address, outcome: "verified_no_pools", observedAt: draft.clockSec }],
      new Map(), { asOfSec: draft.clockSec, maxOutcomeAgeSec: 1800 });
      if (coverage) draft.dexDeploymentSupplyCoverageById.alpha = coverage;
      else delete draft.dexDeploymentSupplyCoverageById.alpha;
      if (scenario === "partial") expect(coverage).toMatchObject({ totalSupplyUsd: 100, unknownSupplyUsd: 40,
        verifiedNoPoolsSupplyRatio: 0.6, unknownChains: ["base"] });
      if (total === nextAfter100) expect(coverage?.verifiedNoPoolsSupplyRatio).toBe(0.9999999999999999);
      if (scenario === "omitted-deployment") expect(coverage).toMatchObject({ unknownSupplyUsd: 0, unknownChains: ["base"] });
      if (scenario === "unavailable-aggregate" || scenario === "overlapping-raw") expect(coverage).toBeNull();
      if (scenario === "legacy-subtotal") draft.dexDeploymentSupplyCoverageById.alpha = {
        totalSupplyUsd: 60, verifiedNoPoolsSupplyUsd: 60, verifiedNoPoolsSupplyRatio: 1,
        observedSupplyUsd: 0, observedSupplyRatio: 0, providerInaccessibleSupplyUsd: 0,
        providerInaccessibleSupplyRatio: 0, unknownSupplyUsd: 0, unknownSupplyRatio: 0, unknownChains: [],
      };
      const fixed = rebuildFixed(draft);
      const extension = makeV9Extension({ clockSec: fixed.clockSec, registryFingerprint: fixed.registryFingerprint });
      extension.assets[0]!.routeReviews = [];
      const result = buildSafetyScoreV9Candidate({ fixedInput: fixed, extension, publishedAtSec: fixed.clockSec });
      expect(result.quarantines).toEqual([]);
      const asset = result.compiledFacts.assets[0]!;
      const card = result.candidate.cards[0]!;
      expect(asset.exitStatus.observationState).toBe(complete ? "known" : scenario === "stale-empty" ? "stale" : "bounded-unknown");
      if (complete) {
        expect(card.pillars.exit.score).toBe(0);
        expect(card.reasonCodes).toContain("no-viable-exit-path");
      } else {
        expect(card.reasonCodes).not.toContain("no-viable-exit-path");
        expect(card.scoreTrace.adverseAttribution.items.some((item) => item.path.startsWith("pillar:exit"))).toBe(false);
        if (scenario === "partial") {
          expect(asset.exitCoverage).toMatchObject({ verifiedNoPoolsSupplyShare: 0.6 });
          expect(card.pillars.exit.score).toBe(20);
        } else {
          expect(asset.exitCoverage).toBeUndefined();
          if (scenario === "omitted-deployment") {
            expect(card.pillars.exit.score).toBe(50);
            expect(card.reasonCodes).toContain("missing-same-notional-route");
          }
        }
      }
    },
  );

  it.each(["unknown", "provider-inaccessible", "stale"] as const)(
    "retains the measured zero on 99.5% of supply with a dust %s deployment", (scenario) => {
      const chainCirculating = { ethereum: point(99_500_000), base: point(500_000) };
      const draft = makeV9FixedInput({ aggregateCirculating: { peggedUSD: 100_000_000 },
        chainSupplyByChain: chainCirculating, dexOverrides: {
          exitRouteObservations: [], exitRouteObservationCoverage: {
            status: "unknown", capabilityMatrixVersion: DEX_ROUTE_CAPABILITY_MATRIX_VERSION,
            retainedPoolCount: 0, observationCount: 0, scoreEligibleObservationCount: 0,
            scoreEligiblePoolCount: 0, unsupportedPoolCount: 0, evidenceCounts: {},
            unsupportedReasons: { deploymentCensusUnsupportedMethod: 1 },
          },
        } });
      const outcomes = [{ chain: ethereum.chain, contractAddress: ethereum.address,
        outcome: "verified_no_pools" as const, observedAt: draft.clockSec }];
      const coverage = computeDexDeploymentSupplyCoverage({
        circulating: draft.aggregateCirculatingById.alpha!.circulating, chainCirculating, contracts: [ethereum, base],
      }, outcomes, new Map(), { asOfSec: draft.clockSec, maxOutcomeAgeSec: 1800 })!;
      if (scenario === "provider-inaccessible") {
        coverage.providerInaccessibleSupplyUsd = coverage.unknownSupplyUsd;
        coverage.providerInaccessibleSupplyRatio = coverage.unknownSupplyRatio;
        coverage.unknownSupplyUsd = 0;
        coverage.unknownSupplyRatio = 0;
      }
      draft.dexDeploymentSupplyCoverageById.alpha = coverage;
      if (scenario === "stale") {
        draft.dexLiqMap.alpha!.updatedAt = draft.clockSec - 5_000;
        draft.dexGenerationId = `dex-liquidity-${draft.clockSec - 5_000}`;
        draft.inputFreshness.dexLiquidity = { ...draft.inputFreshness.dexLiquidity,
          updatedAt: draft.clockSec - 5_000, ageSeconds: 5_000 };
      }
      const fixed = rebuildFixed(draft);
      const extension = makeV9Extension({ clockSec: fixed.clockSec, registryFingerprint: fixed.registryFingerprint });
      extension.assets[0]!.routeReviews = [];
      const result = buildSafetyScoreV9Candidate({ fixedInput: fixed, extension, publishedAtSec: fixed.clockSec });
      expect(result.quarantines).toEqual([]);
      const asset = result.compiledFacts.assets[0]!;
      const card = result.candidate.cards[0]!;
      if (scenario === "stale") {
        expect(asset.exitCoverage).toBeUndefined();
        expect(card.pillars.exit.score).toBe(50);
      } else {
        expect(asset.exitCoverage).toMatchObject({ verifiedNoPoolsSupplyShare: 0.995 });
        expect(card.pillars.exit.score).toBe(0.25);
        expect(V9AssetFactsV3Schema.safeParse(asset).success).toBe(true);
        for (const invalidShare of [-0.001, 1.001, NaN]) {
          expect(V9AssetFactsV3Schema.safeParse({ ...asset,
            exitCoverage: { ...asset.exitCoverage, verifiedNoPoolsSupplyShare: invalidShare },
          }).success).toBe(false);
        }
        expect(V9AssetFactsV3Schema.safeParse({ ...asset, exitCoverage: {
          ...asset.exitCoverage, evidenceRefIds: ["nonexistent-census"],
        } }).success).toBe(false);
      }
    },
  );
});

const reserveBackedAssetId = "usdf-falcon";
const sourceTimestamp = 1791538382;
const fetchedAt = 1791663137;
const runClockSec = 1791663719;
const producerBudgetSec = 8 * 3600;

function routeFreshnessFixture(clockSec = 1791672421) {
  const row = makeSupplyFullRedemption({
    stablecoinId: reserveBackedAssetId, routeFamily: "queue-redeem", sourceMode: "dynamic",
    settlementModel: "queued", accessModel: "whitelisted-onchain", outputAssetType: "stable-basket",
    capacityKind: "live-queue", freshnessKind: "verified-source-timestamp", sourceTimestamp,
    capacityConfidence: "live-proxy", feeBps: 0, updatedAt: runClockSec,
    capacityProfile: { scoringUsd: 10_000_000, scoringHorizon: "queued", capacityProfileConfidence: "live-proxy", modeledExitSizeUsd: 1_000_000 },
    reserveInput: {
      generationId: "reserve:fixture", contentSha256: "a".repeat(64), stablecoinId: reserveBackedAssetId,
      attemptId: "falcon:fixture", configFingerprint: computeLiveReserveConfigFingerprint(WORKER_TRACKED_META_BY_ID.get(reserveBackedAssetId)!.liveReservesConfig!),
      freshness: {
        stale: false, staleReasons: [], assessedAt: runClockSec, fetchedAt, attemptId: "falcon:fixture",
        fetchAgeSec: runClockSec - fetchedAt, fetchBudgetSec: 172800, freshnessMode: "verified",
        sourceFreshnessInvalid: false, sourceTimestamp, sourceAgeSec: runClockSec - sourceTimestamp,
        sourceAgeBudgetSec: 259200, sourceAgeBudgetCap: "adapter",
      },
    },
  });
  const observation = buildRedemptionExitRouteObservation({
    stablecoinId: reserveBackedAssetId, config: getRedemptionBackstopConfig(reserveBackedAssetId)!, capacityProfile: row.capacityProfile,
    scoringCapacityUsd: 10_000_000, supplyUsd: 100_000_000, routeStatus: "open", resolutionState: "resolved",
    sourceMode: "dynamic", capacityConfidence: "live-proxy", capacityKind: "live-queue",
    freshnessKind: "verified-source-timestamp", evidenceObservedAt: sourceTimestamp,
    resolvedFeeBps: 0, settlementDelaySec: 7 * 86400, now: runClockSec,
  })!;
  row.capacityProfile!.exitRouteObservations = [observation];
  const draft = makeV9FixedInput({ assetId: reserveBackedAssetId, clockSec });
  draft.redemptionBackstopMap = { [reserveBackedAssetId]: row };
  draft.redemptionStale = false;
  draft.redemptionGenerationId = "redemption:clock-fixture";
  draft.inputFreshness.redemptionBackstops = { updatedAt: runClockSec, ageSeconds: clockSec - runClockSec, stale: false };
  const fixed = rebuildFixed(draft);
  const extension = makeV9Extension({ assetId: reserveBackedAssetId, clockSec, registryFingerprint: fixed.registryFingerprint });
  extension.assets[0]!.routeReviews = buildSafetyScoreV9RouteReviews(fixed, reserveBackedAssetId);
  extension.routeFreshness.redemptionMaxAgeSec = producerBudgetSec;
  return { row, observation, fixed, extension };
}

describe("reserve-backed redemption route clock admission", () => {
  it("keeps a current consumed disclosure without mistaking its date for the redemption cron clock", () => {
    const { fixed, extension, observation } = routeFreshnessFixture();
    const context = factBuilderContext(fixed, extension);
    const route = buildRoutes(context, buildSupply(context)).exitRoutes.find((candidate) => candidate.lane === "redemption")!;
    expect(route.status.observationState).toBe("known");
    expect(route.status.gapIds).toEqual([]);
    expect(context.evidence.get(route.status.evidenceRefIds[0]!)?.observedAtSec).toBe(sourceTimestamp);
    expect(observation.observedAt).toBe(sourceTimestamp);
    // This fix does not turn the seven-day queue into an atomic exit.
    expect(observation.scoreEligible).toBe(false);
    expect(observation.settlementHorizonSec).toBe(7 * 86400);
  });

  it("expires at the original redemption-run budget, including its exact boundary", () => {
    const { observation, row } = routeFreshnessFixture();
    const budget = reserveBackedRedemptionRouteMaxAgeSec(observation, row, producerBudgetSec);
    expect(sourceTimestamp + budget).toBe(runClockSec + producerBudgetSec);
    for (const offset of [0, 1]) {
      const { fixed, extension } = routeFreshnessFixture(runClockSec + producerBudgetSec + offset);
      const context = factBuilderContext(fixed, extension);
      const route = buildRoutes(context, buildSupply(context)).exitRoutes.find((candidate) => candidate.lane === "redemption")!;
      expect(route.status.observationState).toBe(offset === 0 ? "known" : "stale");
    }
  });

  it("carries an admitted disclosure through the run budget but never past it (10.26)", () => {
    const { observation, row } = routeFreshnessFixture();
    // The source budget lapses one second after the run admitted it; the
    // disclosure is carried until the run's own budget, not one second.
    row.updatedAt = sourceTimestamp + 259200 - 1;
    row.reserveInput!.freshness.assessedAt = row.updatedAt;
    row.reserveInput!.freshness.fetchedAt = row.updatedAt;
    expect(sourceTimestamp + reserveBackedRedemptionRouteMaxAgeSec(observation, row, producerBudgetSec))
      .toBe(row.updatedAt + producerBudgetSec);
    // A run assessed after either budget lapsed cannot admit or renew it.
    row.updatedAt = sourceTimestamp + 259200 + 1;
    row.reserveInput!.freshness.assessedAt = row.updatedAt;
    row.reserveInput!.freshness.fetchedAt = row.updatedAt;
    expect(reserveBackedRedemptionRouteMaxAgeSec(observation, row, producerBudgetSec)).toBe(0);
    row.updatedAt = sourceTimestamp + 172800 + 1;
    row.reserveInput!.freshness.assessedAt = row.updatedAt;
    row.reserveInput!.freshness.fetchedAt = sourceTimestamp;
    expect(reserveBackedRedemptionRouteMaxAgeSec(observation, row, producerBudgetSec)).toBe(0);
  });

  it("rejects mismatched source bindings and does not widen retained or unverified evidence", () => {
    const { observation, row } = routeFreshnessFixture();
    row.reserveInput!.freshness.sourceTimestamp = sourceTimestamp + 1;
    expect(reserveBackedRedemptionRouteMaxAgeSec(observation, row, producerBudgetSec)).toBe(0);
    row.reserveInput!.freshness.sourceTimestamp = sourceTimestamp;
    row.reserveInput!.freshness.freshnessMode = "unverified";
    expect(reserveBackedRedemptionRouteMaxAgeSec(observation, row, producerBudgetSec)).toBe(0);
    delete row.reserveInput;
    expect(reserveBackedRedemptionRouteMaxAgeSec(observation, row, producerBudgetSec)).toBe(producerBudgetSec);
  });
});
