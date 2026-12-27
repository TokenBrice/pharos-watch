import { buildFluidLiquidityLayerResourceKey } from "../measured-execution-deployment-policies";
import { describe, expect, it } from "vitest";
import { loadV9MethodologyPolicy, V9_CANDIDATE_POLICY_V1 } from "../safety-score-v9/policy";
import type { V9AssetFactsBase } from "../../types/safety-score-v9-facts";
import {
  evaluateV9Exit,
  isV9CreditableNonAtomicRedemption,
  projectV9ExitEvaluationRoute,
  selectV9ExitCirculatingUsd,
  resolveV9DistinctExitCapacity,
  resolveV9ExitCapacityAtRequest,
  selectV9ExitStressRequest,
  type V9ExitEvaluationRoute,
  type V9ExitEvaluationResult,
} from "../safety-score-v9/exit";
import {
  makeExitRoute,
  makeExitGap as gap,
  makeDocumentedRedemption,
  makeNormalizedExitRoute,
} from "./safety-score-v9-exit.test-support";
import {
  admitExitExecutionCertificate,
  exitExecutionInputGenerationId,
  exitExecutionReviewDigest,
  validateExitExecutionModelReviews,
} from "../safety-score-v9/exit-execution";
import { makeExecutionCertificate } from "./safety-score-v9-exit-execution.test-support";
import executionReviews from "../../data/safety-score-v9/exit-execution-model-reviews-v1.json";
import { domainDigest } from "../safety-score-v9/primitives";

const P = V9_CANDIDATE_POLICY_V1;
type ExitInput = Parameters<typeof evaluateV9Exit>[0];

const route = (overrides: Partial<V9ExitEvaluationRoute> = {}): V9ExitEvaluationRoute =>
  makeExitRoute({ capacityEvidenceTier: "live-direct", ...overrides });
const documentedRedemption = (overrides: Partial<V9ExitEvaluationRoute> = {}): V9ExitEvaluationRoute =>
  makeDocumentedRedemption({ capacityEvidenceTier: "documented", ...overrides });
const dexRoute = (overrides: Partial<V9ExitEvaluationRoute> = {}): V9ExitEvaluationRoute => route({
  routeKey: "dex:usdc-circle:pool", lane: "dex", routeFamily: "dex-amm",
  evidenceKind: "measured-executable-depth", ...overrides,
});
const pt = (requestedNotionalUsd: number, executableUsd: number, executionCostBps = 0, maxCostBps = 200) => ({
  requestedNotionalUsd, maxCostBps, executableUsd,
  completionRatio: executableUsd / requestedNotionalUsd, executionCostBps,
});
const evalExit = (input: ExitInput, policy = P) => evaluateV9Exit(input, policy);
const evalRoutes = (
  routes: V9ExitEvaluationRoute[],
  extra: Partial<Omit<ExitInput, "routes">> = {},
  policy = P,
) => evaluateV9Exit({ circulatingUsd: 20_000_000, ...extra, routes }, policy);
const stressReq = (supply: number | null) => selectV9ExitStressRequest(supply, P);
type CurvePoint = V9ExitEvaluationRoute["capacityCurve"][number];
const BASE_CURVE = route().capacityCurve;
const curve = (patch: Partial<CurvePoint> | ((p: CurvePoint) => CurvePoint)) =>
  BASE_CURVE.map((p) => (typeof patch === "function" ? patch(p) : { ...p, ...patch }));
const indepRoute = (routeKey: string, domain: string, extra: Partial<V9ExitEvaluationRoute> = {}) =>
  route({ routeKey, failureDomains: [domain], physicalResourceKeys: [routeKey], ...extra });

function certificateRoute(o: { routeKey?: string; certification: "exact-lower-bound" | "exact-complete"; physicalResourceKeys?: string[]; requestedNotionalUsd?: number; executionCostBps?: number; modelConfidence?: V9ExitEvaluationRoute["modelConfidence"]; rawUnits?: string }) {
  const review = validateExitExecutionModelReviews(executionReviews, P).find((e) => e.identity.assetId === "susds-sky")!;
  const clockSec = Math.ceil(Date.parse(review.reviewedAt) / 1000), model = P.policy.semantic.exit.executionModels[review.modelId]!;
  const requestedNotionalUsd = o.requestedNotionalUsd ?? 100_000, executionCostBps = o.executionCostBps ?? 200;
  const requestedRawInput = (BigInt(requestedNotionalUsd) * 10n ** BigInt(review.producer.inputDecimals)).toString(), certificate = makeExecutionCertificate();
  Object.assign(certificate, { modelId: review.modelId, identity: review.identity, holder: review.holder, reviewDigest: exitExecutionReviewDigest(review), observedAtSec: clockSec, sourceMaxAgeSec: model.sourceMaxAgeSec, priceMaxAgeSec: model.priceMaxAgeSec });
  certificate.source.timestamp = clockSec;
  certificate.observationGenerationId = domainDigest("safety-score-v10.exit-execution-source.v1", certificate.source);
  Object.assign(certificate.inputReference, { assetKey: review.identity.assetId, deployment: review.identity.deployment, decimals: review.producer.inputDecimals, observedAtSec: clockSec });
  certificate.inputGenerationId = exitExecutionInputGenerationId(review.identity.assetId, { requestedNotionalUsd, maxCostBps: 200 }, certificate.inputReference);
  certificate.gates = model.requiredGates.map((gateId) => ({ gateId, verdict: "passed", evidenceId: `observed:${gateId}`, observedAtSec: clockSec, reason: null }));
  const point = certificate.points[0]!;
  Object.assign(point, { certification: o.certification, requestedNotionalUsd, executableUsd: requestedNotionalUsd, executionCostBps, allInCostBps: executionCostBps, requestedRawInput, executedRawInput: requestedRawInput, fees: [] });
  Object.assign(point.outputs[0]!, { assetKey: review.identity.outputAssetKeys[0], deployment: `${review.producer.chain}:${review.producer.outputToken}`, decimals: review.producer.outputDecimals, observedAtSec: clockSec, rawUnits: o.rawUnits ?? (BigInt(requestedNotionalUsd) * 98n * 10n ** BigInt(review.producer.outputDecimals) / 100n).toString() });
  return { assetId: review.identity.assetId, clockSec, certificate, route: route({ ...(o.routeKey ? { routeKey: o.routeKey } : {}), executionModelId: certificate.modelId, executionCertificate: certificate, modelConfidence: o.modelConfidence ?? "medium", observationConfidence: "medium", coverageClass: o.certification, capacityCurve: [pt(point.requestedNotionalUsd, point.executableUsd, executionCostBps, point.maxCostBps)], ...(o.physicalResourceKeys ? { physicalResourceKeys: o.physicalResourceKeys } : {}) }) };
}

function expectMissingRoute(result: V9ExitEvaluationResult) {
  expect(result.reasons).toContain("missing-same-notional-route");
  expect(result.reasons).not.toContain("no-viable-exit-path");
}

describe("typed Exit route identity", () => {
  it("projects fact identity independently of the opaque publication key", () => {
    const fact = makeNormalizedExitRoute({
      routeKey: "redemption:generation:redemption:colliding:coin:offchain-issuer",
      routeId: "redemption:coin:offchain-issuer", lane: "redemption",
    });
    expect(projectV9ExitEvaluationRoute(fact)).toMatchObject({ routeKey: fact.routeKey, routeId: fact.routeId, lane: fact.lane });
  });

  it.each([
    { name: "included", overrides: {}, included: true },
    { name: "excluded capacity", overrides: { scoreEligible: false, evidenceKind: "unsupported", capacityCurve: [] }, included: false },
    { name: "incomparable request", overrides: { capacityCurve: [] }, included: false },
    { name: "immaterial lower bound", overrides: { coverageClass: "exact-lower-bound", capacityCurve: [pt(1_000_000, 1)] }, included: false },
  ] satisfies { name: string; overrides: Partial<V9ExitEvaluationRoute>; included: boolean }[])(
    "retains exact identity for $name",
    ({ overrides, included }) => {
      const candidate = route({ routeKey: "opaque:generation", routeId: "redemption:coin:stablecoin-redeem", lane: "redemption", ...overrides });
      expect(evalRoutes([candidate]).routes[0]).toMatchObject({
        routeKey: candidate.routeKey, routeId: candidate.routeId, lane: candidate.lane, included,
      });
    },
  );
});

describe("selectV9ExitStressRequest", () => {
  it.each([
    [1, 1_000_000], [19_999_999, 1_000_000], [20_000_000, 1_000_000], [20_000_001, 1_000_000.05],
    [100_000_000, 5_000_000], [499_999_999, 24_999_999.95], [500_000_000, 25_000_000], [500_000_001, 25_000_000],
  ])("clamps supply %s at the $1m floor and $25m maximum without snapping", (supply, expected) => {
    const request = stressReq(supply);
    expect(request.requestedNotionalUsd).toBeCloseTo(expected, 6);
    expect(request.maxCostBps).toBe(200);
    expect(request.rawSupplyRequestUsd).toBeCloseTo(Math.min(25_000_000, Math.max(100_000, supply * 0.05)), 6);
  });

  it("retains a smaller measured execution as a lower bound at the $1m floor", () => {
    const candidate = dexRoute({ evidenceKind: "reserve-based-amm-simulation", outputValueRetention: 0.8,
      coverageClass: "exact-lower-bound", capacityCurve: [pt(100_000, 100_000)] });
    const result = evalRoutes([candidate], { circulatingUsd: 125_000 });
    expect(result.stressRequest!.requestedNotionalUsd).toBe(1_000_000);
    expect(result.routes[0]).toMatchObject({
      included: true, testedInput: { testedNotionalUsd: 100_000, inputCapacityUsd: 100_000 },
      capacityPoint: { requestedNotionalUsd: 1_000_000, executableUsd: 80_000, completionRatio: 0.08 },
    });
    expect(result.reasons).not.toContain("no-viable-exit-path");
  });

  it.each(["high", "low"] as const)("keeps thin measured depth below the stress floor measured (%s confidence)", (modelConfidence) => {
    const candidate = route({ coverageClass: "exact-lower-bound", modelConfidence, capacityCurve: [pt(100_000, 6_900, 200)] });
    const previousPolicy = structuredClone(P.policy);
    previousPolicy.semantic.exit.stressRequest.floorUsd = 100_000;
    const before = evalRoutes([candidate], { circulatingUsd: 125_000 }, loadV9MethodologyPolicy(previousPolicy));
    const after = evalRoutes([candidate], { circulatingUsd: 125_000 });
    expect(after.stressRequest).toMatchObject({ requestedNotionalUsd: 1_000_000, rawSupplyRequestUsd: 100_000 });
    expect(after.routes[0]).toMatchObject({ included: true, exclusionReason: null, capacityPoint: { requestedNotionalUsd: 1_000_000, executableUsd: 6_900 } });
    expect(after.routes[0]!.components!.capacity).toBeLessThan(before.routes[0]!.components!.capacity!);
    expect(after.score).toBeLessThanOrEqual(before.score!);
    expect(after.score).toBeLessThanOrEqual(50);
    expect(after.limitedEvidenceCauses).toEqual([]);
    expect(after.reasons).not.toContain("missing-same-notional-route");
  });

  it.each([[999.99, false], [1_000, true]] as const)("tests thin capacity %s against the unfloored materiality boundary", (executableUsd, included) => {
    const result = evalRoutes([route({ coverageClass: "exact-lower-bound", capacityCurve: [pt(100_000, executableUsd)] })], { circulatingUsd: 125_000 });
    expect(result.routes[0]!.included).toBe(included);
    if (included) expect(result.score).toBeLessThanOrEqual(50);
  });

  it.each([null, 0, NaN, -1])("uses maximum stress sizing without usable supply (%s)", (supply) => {
    expect(stressReq(supply)).toMatchObject({ requestedNotionalUsd: 25_000_000, rawSupplyRequestUsd: 25_000_000 });
  });

  it("evaluates current routes at maximum stress without usable supply sizing", () => {
    const result = evalRoutes([route()], { circulatingUsd: null });
    expect(result.stressRequest?.requestedNotionalUsd).toBe(25_000_000);
    expect(result.routes[0]).toMatchObject({ included: true, capacityPoint: { requestedNotionalUsd: 25_000_000 } });
    expect(result.reasons).toContain("missing-same-notional-route");

    const lowerBound = evalRoutes([route({ capacityCurve: route().capacityCurve.filter((p) => p.requestedNotionalUsd < 25_000_000) })], { circulatingUsd: null });
    expect(lowerBound.primaryRouteKey).toBe("redemption:issuer");
    expect(lowerBound.routes[0]!.capacityPoint).toMatchObject({ requestedNotionalUsd: 25_000_000, executableUsd: 10_000_000, completionRatio: 0.4 });
  });

  it.each([20_000_000, 200_000_000])("has no request-grid cliff around %s supply", (boundary) => {
    const candidate = route({ coverageClass: "exact-lower-bound", capacityCurve: [pt(boundary * 0.05, boundary * 0.05)] });
    const below = evalRoutes([candidate], { circulatingUsd: boundary - 1 });
    const above = evalRoutes([candidate], { circulatingUsd: boundary + 1 });
    expect(above.stressRequest!.requestedNotionalUsd).toBeCloseTo((boundary + 1) * 0.05, 6);
    expect(above.routes[0]).toMatchObject({ included: true, capacityPoint: { executableUsd: boundary * 0.05 } });
    expect(above.routes[0]!.capacityPoint!.completionRatio).toBeCloseTo(boundary / (boundary + 1), 2);
    expect(above.limitedEvidenceCauses).toEqual([]);
    expect(Math.abs(above.score! - below.score!)).toBeLessThan(0.1);
  });
});

describe("exact physical rail precedence", () => {
  it.each([0, 40_000])("never substitutes modeled capacity for a current certificate proving $%s", (executableUsd) => {
    const certificate = makeExecutionCertificate();
    const point = certificate.points[0]!;
    point.executableUsd = executableUsd;
    point.certification = "exact-complete";
    const certified = route({
      routeKey: "certificate", executionModelId: certificate.modelId, executionCertificate: certificate,
      capacityCurve: [pt(point.requestedNotionalUsd, executableUsd, point.executionCostBps, point.maxCostBps)],
      physicalResourceKeys: ["endpoint:fixture"], failureDomains: ["certified:fixture"],
    });
    const modeled = route({
      routeKey: "modeled", physicalResourceKeys: ["endpoint:fixture"],
      capacityCurve: [pt(100_000, 100_000)], failureDomains: ["modeled:fixture"],
    });
    const request = stressReq(2_000_000);
    const result = resolveV9DistinctExitCapacity([modeled, certified], request, P);
    expect(result.includedRouteKeys).toEqual(["certificate"]);
    expect(result.valuedExecutableUsd).toBe(executableUsd);
    expect(resolveV9DistinctExitCapacity([certified, { ...modeled, routeKey: "other-rail", physicalResourceKeys: ["endpoint:other"] }], request, P).valuedExecutableUsd)
      .toBe(executableUsd + 100_000);
    expect(resolveV9DistinctExitCapacity([{ ...certified, observationState: "stale" as const }, modeled], request, P).includedRouteKeys)
      .toContain(modeled.routeKey);
  });

  it("keeps a higher-scoring model primary when the same-rail certificate is a lower bound", () => {
    const certificate = certificateRoute({ routeKey: "certificate", certification: "exact-lower-bound", physicalResourceKeys: ["rail:fixture"] });
    const modeled = route({ physicalResourceKeys: ["rail:fixture"] });
    const capacity = resolveV9DistinctExitCapacity([modeled, certificate.route], stressReq(2_000_000), P);
    expect(capacity.includedRouteKeys).toEqual(["certificate", "redemption:issuer"]);
    expect(capacity.valuedExecutableUsd).toBe(1_000_000);

    const result = evalRoutes([modeled, certificate.route], { circulatingUsd: 2_000_000, assetId: certificate.assetId, clockSec: certificate.clockSec });
    expect(result.primaryRouteKey).toBe("redemption:issuer");
    expect(result.routes.find((e) => e.routeKey === "certificate")).toMatchObject({ included: true });
    expect(result.routes.find((e) => e.routeKey === "certificate")!.score).not.toBeNull();
    expect(result.diversificationBonus).toBe(0);
  });

  it.each<{
    name: string; measured: number; claimed: number; ask: number; supersedes: boolean;
    certification?: "exact-complete" | "exact-lower-bound"; stale?: boolean;
  }>([
    { name: "arcusdc-sized sub-ask receipt", measured: 4_250_000, claimed: 12_580_000, ask: 25_000_000, supersedes: false },
    { name: "senrlusdv2-sized full-ask receipt", measured: 20_730_000, claimed: 44_590_000, ask: 20_730_000, supersedes: true },
    { name: "one dollar below modeled capacity", measured: 4_250_000, claimed: 4_250_001, ask: 25_000_000, supersedes: false },
    { name: "exact modeled capacity below ask", measured: 4_250_000, claimed: 4_250_000, ask: 25_000_000, supersedes: true },
    { name: "above modeled capacity below ask", measured: 4_250_001, claimed: 4_250_000, ask: 25_000_000, supersedes: true },
    { name: "above ask below modeled capacity", measured: 25_000_001, claimed: 30_000_000, ask: 25_000_000, supersedes: true },
    { name: "lower bound covering ask", measured: 25_000_000, claimed: 12_580_000, ask: 25_000_000, certification: "exact-lower-bound", supersedes: false },
    { name: "stale complete receipt covering ask", measured: 25_000_000, claimed: 12_580_000, ask: 25_000_000, stale: true, supersedes: false },
  ])("supersedes only measured coverage: $name", ({ measured, claimed, ask, supersedes, certification = "exact-complete", stale = false }) => {
    const certificate = certificateRoute({ routeKey: "certificate", certification, requestedNotionalUsd: measured, physicalResourceKeys: ["rail:fixture"] });
    if (stale) certificate.route.observationState = "stale";
    const modeled = route({
      routeKey: "modeled", physicalResourceKeys: ["rail:fixture"],
      capacityCurve: [pt(Math.max(ask, claimed), claimed)],
    });
    const circulatingUsd = ask / 0.05;
    const capacity = resolveV9DistinctExitCapacity([modeled, certificate.route], stressReq(circulatingUsd), P);
    expect(capacity.includedRouteKeys.includes("modeled")).toBe(!supersedes);
    expect(capacity.valuedExecutableUsd).toBe(supersedes ? Math.min(measured, ask) : Math.min(stale ? claimed : Math.max(measured, claimed), ask));

    const result = evalRoutes([modeled, certificate.route], { circulatingUsd, assetId: certificate.assetId, clockSec: certificate.clockSec });
    const modeledTrace = result.routes.find((e) => e.routeKey === "modeled")!;
    if (!stale) expect(result.routes.find((trace) => trace.routeKey === "certificate")?.testedInput)
      .toEqual({ inputCapacityUsd: measured, testedNotionalUsd: measured });
    expect(modeledTrace.included).toBe(!supersedes);
    expect(modeledTrace.score === null).toBe(supersedes);
    expect(result.primaryRouteKey).toBe(supersedes ? "certificate" : "modeled");
    expect(result.diversificationBonus).toBe(0);
  });

  it("does not reward losing a vault certificate just below the current ask", () => {
    const physicalResourceKeys = ["execution-endpoint:ethereum:vault"];
    const { route: receipt, assetId, clockSec } = certificateRoute({
      routeKey: "receipt", certification: "exact-complete", requestedNotionalUsd: 999_900, executionCostBps: 0, rawUnits: (999_900n * 10n ** 18n).toString(), physicalResourceKeys,
    });
    const fallback = route({ routeId: "stablecoin-redeem", physicalResourceKeys, capacityCurve: [pt(1_000_000, 999_900)] });
    const before = evalRoutes([receipt, fallback], { assetId, clockSec });
    expect(before.primaryRouteKey).toBe("receipt");
    receipt.executionCertificate!.reviewDigest = "0".repeat(64);
    const after = evalRoutes([receipt, fallback], { assetId, clockSec });
    expect(after.primaryRouteKey).toBe(fallback.routeKey);
    expect(after.score!).toBeLessThan(before.score!);
  });

  it("does not treat issuer identity as exact rail identity or independent capacity", () => {
    const left = route({ routeKey: "left", physicalResourceKeys: ["issuer:fixture"], failureDomains: ["issuer:fixture"] });
    const result = evalRoutes([left, { ...left, routeKey: "right" }]);
    expect(result.diversificationBonus).toBe(0);
    expect(result.diversificationRouteKey).toBeNull();
  });
});

describe("Exit circulating amount admission", () => {
  const supply: V9AssetFactsBase["supply"] = {
    status: {
      applicability: { state: "required", policyRuleId: "v9.supply.bridge-materiality", rationale: null, gapId: null },
      observationState: "bounded-unknown", evidenceRefIds: ["aggregate-supply"], gapIds: ["bridge-materiality"],
    },
    sourceGenerationId: "fixture-supply", sourceKind: "aggregate-circulating",
    circulatingUnits: null, referencePriceUsd: null, circulatingUsd: 100_000_000,
    chainDistribution: null, selectedBridgeRoutes: [], selectedRouteSupplyShare: null,
    unknownRouteSupplyShare: null, unreviewedRouteSupplyShare: null, failureDomains: [],
  };

  it("uses the known amount without claiming that the distribution is known", () => {
    expect(stressReq(selectV9ExitCirculatingUsd(supply))).toMatchObject({ rawSupplyRequestUsd: 5_000_000, requestedNotionalUsd: 5_000_000 });
  });

  it.each(["missing", "stale", "unsupported"] as const)("refuses a numeric amount whose observation is %s", (observationState) => {
    expect(selectV9ExitCirculatingUsd({ ...supply, status: { ...supply.status, observationState } })).toBeNull();
  });

  it("refuses an unknown amount even when distribution is the attributed gap", () => {
    expect(selectV9ExitCirculatingUsd({ ...supply, circulatingUsd: null })).toBeNull();
    expect(selectV9ExitCirculatingUsd({
      ...supply,
      status: { ...supply.status, applicability: { state: "required", policyRuleId: "v9.supply.current", rationale: null, gapId: null } },
    })).toBeNull();
  });
});

describe("evaluateV9Exit", () => {
  it.each(["missing-supply", "stale-supply", "unusable-supply"] as const)("retains %s sizing uncertainty independently of route evidence", (sizingUncertaintyReason) => {
    const r = evalRoutes([route()], { circulatingUsd: null, supplyObservedAtSec: 1_700_000_000, sizingUncertaintyReason });
    expect(r.stressRequest).toMatchObject({ requestedNotionalUsd: 25_000_000, supplyObservedAtSec: 1_700_000_000, sizingUncertaintyReason });
    expect(r.routes).toHaveLength(1);
  });

  it("handles cost rejection, 1:1 redemption, terms gaps, measured zeros, institutional access, and score-25 floor", () => {
    const req = stressReq(20_000_000), small = pt(100_000, 100_000), larger = pt(25_000_000, 0);
    expect([resolveV9ExitCapacityAtRequest([larger, small], req), resolveV9ExitCapacityAtRequest([{ ...larger, executionCostBps: 201 }, small], req)?.executableUsd]).toEqual([null, 100_000]);
    const full = evalRoutes([route()]);
    expect([full.primaryRouteKey, full.score! >= 90]).toEqual(["redemption:issuer", true]);
    const gapC = route({ routeKey: "redemption:terms-gap", scoreEligible: false, coverageClass: "diagnostic", evidenceKind: "documented-terms", feeEvidence: "disclosed-unquantified" });
    const gR = evalRoutes([gapC]), gM = evalRoutes([{ ...gapC, capacityCurve: [] }]);
    expect([gR.primaryRouteKey, gM.score, gM.primaryRouteKey]).toEqual([gapC.routeKey, 50, null]);
    expect(gR.routes[0]).toMatchObject({ included: true, score: 70, components: { cost: 50 } });
    const zR = evalRoutes([route({ capacityCurve: curve({ executableUsd: 0, completionRatio: 0 }) }), route({ routeKey: "missing", capacityCurve: [], feeEvidence: "disclosed-unquantified" })]);
    expect([zR.score, zR.primaryRouteKey]).toEqual([0, "redemption:issuer"]);
    const inst = evalRoutes([route({ routeKey: "redemption:institutional", evidenceKind: "documented-terms", access: "issuer-api", holderEligibility: "verified-customer", settlement: "same-day", settlementDelaySec: 86_400, modelConfidence: "medium", feeEvidence: "disclosed-unquantified" })], { circulatingUsd: 1_000_000_000 });
    expect(inst.routes[0]).toMatchObject({ components: { access: 55, cost: 50, capacity: 78.3 }, supportedComponentCeiling: 75.325, confidenceFactor: 0.85 });
    expect(inst.routes[0]!.score).toBeCloseTo(64.02625, 10);
    const fl = evalRoutes([route({ access: "manual", modelConfidence: "low", capacityCurve: curve({ executionCostBps: 920 / 7 }) })]);
    expect(fl.routes[0]!.score).toBeCloseTo(25, 10);
    expect([fl.score, fl.primaryRouteKey !== null]).toEqual([25, true]);
  });

  it("preserves route settlement delays and credits a 30-day queue", () => {
    const imm = route({ routeKey: "redemption:immediate" }), nt = route({ routeKey: "redemption:near-term", settlement: "same-day", settlementDelaySec: 86_400 }), q = route({ routeKey: "redemption:queued", settlement: "queued", settlementDelaySec: 30 * 86_400 });
    const r = evalRoutes([q, nt, imm]);
    expect([r.stressRequest?.comparisonWindowSec, r.primaryRouteKey, r.routes.find((e) => e.routeKey === q.routeKey)!.settlementDelaySec, r.routes.find((e) => e.routeKey === nt.routeKey)?.settlementDelaySec]).toEqual([300, imm.routeKey, 30 * 86_400, 86_400]);
    const q30 = evalRoutes([route({ routeKey: "redemption:30-day-queue", settlement: "queued", settlementDelaySec: 30 * 86_400 })]);
    expect([q30.score! > 0, q30.primaryRouteKey, q30.routes[0]?.settlementDelaySec]).toEqual([true, "redemption:30-day-queue", 30 * 86_400]);
  });

  const queuedZero = (): Partial<V9ExitEvaluationRoute> => ({ access: "whitelisted-onchain", holderEligibility: "issuer-discretionary", queueDepthUsd: 3_104.889979, execution: "opaque", capacityCurve: [pt(100_000, 0), pt(1_000_000, 0)] });
  it.each([
    { name: "eEARN-like unproven settlement bound", overrides: { ...queuedZero(), settlementBoundUnproven: true }, circulatingUsd: 5_800_000, reason: "unproven-settlement-bound", checkConfidence: true },
    { name: "non-score-eligible queued zero", overrides: queuedZero(), circulatingUsd: 5_800_000, reason: "missing-same-notional-route", checkConfidence: false },
    { name: "immaterial reserve lower bound", overrides: { routeKey: "redemption:autousd-operator-queue", settlementDelaySec: 30 * 86_400, capacityCurve: [pt(1_000_000, 1_000, 5)] }, circulatingUsd: 20_000_000, reason: "missing-same-notional-route", checkConfidence: false },
  ] as const)("treats $name as bounded uncertainty instead of exhaustion", ({ overrides, circulatingUsd, reason, checkConfidence }) => {
    const r = evalRoutes([route({ routeKey: "redemption:eearn-operator-queue", routeFamily: "protocol-redemption", scoreEligible: false, evidenceKind: "live-reserve-state", settlement: "queued", capacityScoringHorizon: "queued", ...overrides })], { circulatingUsd, portfolioStatus: "reviewed-complete" });
    expect([r.score, r.primaryRouteKey, r.reasons.includes(reason), r.reasons.includes("no-viable-exit-path")]).toEqual([50, null, true, false]);
    expect(r.routes[0]).toMatchObject({ included: false, exclusionReason: reason, score: null, ...(checkConfidence ? { observationConfidence: "high", modelConfidence: "high", confidenceFactor: null, capacityPoint: null, components: null } : {}) });
  });

  it("prices queue/min-redeem constraints, ignores weak optional routes, and scales independent redundancy", () => {
    const base = route({ routeKey: "redemption:queue-terms", capacityScoringHorizon: "queued", settlement: "queued", settlementDelaySec: 30 * 86_400, access: "issuer-api", dailyLimitUsd: 1_000_000 });
    const unc = evalRoutes([base]), con = evalRoutes([{ ...base, queueDepthUsd: 1_500_000, minRedeemUsd: 1_000_000 }]);
    expect(con.score!).toBeLessThan(unc.score!);
    expect(con.routes[0]).toMatchObject({ capacityScoringHorizon: "queued", settlementDelaySec: 30 * 86_400, queueDepthUsd: 1_500_000, dailyLimitUsd: 1_000_000, minRedeemUsd: 1_000_000, capsApplied: expect.arrayContaining(["queue-backlog:0.65", "minimum-redeem:0.75"]) });
    const strong = route(), b0 = evalRoutes([strong]), wk = evalRoutes([strong, dexRoute({ routeKey: "dex:weak", capacityCurve: [pt(1_000_000, 10_000, 150)], failureDomains: ["redemption-rail:issuer"], physicalResourceKeys: ["rail:issuer"] })]);
    expect([wk.score, wk.reasons.includes("correlated-exit-routes")]).toEqual([b0.score, true]);
    const ind = evalRoutes([strong, dexRoute({ routeKey: "dex:independent", failureDomains: ["dex-protocol:independent", "chain:ethereum"], physicalResourceKeys: ["pool:independent"] })]);
    expect([ind.diversificationRouteKey !== null, ind.diversificationBonus > 0, ind.score! < 100]).toEqual([true, true, true]);
    const ps = ind.routes.find((e) => e.routeKey === ind.primaryRouteKey)!.score!, bs = ind.routes.find((e) => e.routeKey === ind.diversificationRouteKey)!.score!;
    expect(ind.diversificationBonus).toBeCloseTo(Math.min(100 - ps, 100 * P.policy.semantic.exit.independentRouteBenefitLimit) * (bs / 100), 2);
  });

  it("handles diagnostic coverage, unresolved outputs, output-value loss, and cost sentinel monotonicity", () => {
    const lb = evalRoutes([route({ coverageClass: "exact-lower-bound" })]), dg = evalRoutes([route({ coverageClass: "diagnostic" })]);
    expect([lb.score !== null, dg.score, dg.primaryRouteKey, dg.reasons.includes("unsupported-same-notional-route"), lb.score! > dg.score!]).toEqual([true, 50, null, true, true]);
    const rev = evalRoutes([route({ coverageClass: "diagnostic" })], { portfolioStatus: "reviewed-complete" }), inc = evalRoutes([route({ coverageClass: "diagnostic" })], { portfolioStatus: "incomplete" }), emp = evalRoutes([], { portfolioStatus: "incomplete" });
    expect([rev.score, rev.reasons.includes("no-viable-exit-path"), inc.score, inc.primaryRouteKey, inc.reasons, emp.reasons, emp.score]).toEqual([50, false, 50, null, ["missing-same-notional-route", "unsupported-same-notional-route"], ["missing-same-notional-route"], 50]);
    expect(inc.routes[0]).toMatchObject({ included: false, score: null, capacityPoint: null, exclusionReason: "unsupported-same-notional-route" });
    const unres = evalRoutes([route(), route({ routeKey: "dex:unknown-output", outputResolved: false })]);
    expect([unres.score !== null, unres.reasons.includes("unresolved-exit-output"), unres.routes.find((t) => t.routeKey === "dex:unknown-output")?.exclusionReason]).toEqual([true, false, "unresolved-exit-output"]);
    expect(evalRoutes([route({ outputValueRetention: 0.6 })]).score).toBeLessThan(evalRoutes([route()]).score!);
    const tr = (c: number) => evalRoutes([dexRoute({ routeKey: "dex:measured-cost", feeEvidence: c === 200 ? "disclosed-unquantified" : null, capacityCurve: [pt(1_000_000, 1_000_000, c)] })]).routes.find((e) => e.routeKey === "dex:measured-cost")!;
    const bu = tr(200), fav = tr(80), adv = tr(180);
    expect([bu.components?.cost, fav.components!.cost! > 50, fav.score! > bu.score!, adv.components!.cost! < 50, adv.score! < bu.score!]).toEqual([50, true, true, true, true]);
    const ss = [0, 20, 50, 80, 100, 120, 150, 180, 199].map((c) => tr(c).score!);
    expect(ss.every((s, i) => i === 0 || s <= ss[i - 1]!)).toBe(true);
  });

  it.each([
    { modelConfidence: "medium", modelFactor: 0.865, confidenceFactor: 0.865 },
    { modelConfidence: "high", modelFactor: 1, confidenceFactor: 0.865 },
    { modelConfidence: "low", modelFactor: 0.35, confidenceFactor: 0.35 },
  ] as const)("prices certificate credit by measured coverage and keeps a $modelConfidence review priced as reviewed", ({ modelConfidence, modelFactor, confidenceFactor }) => {
    const traces = [199.99, 200].map((executionCostBps) => {
      const built = certificateRoute({
        certification: "exact-complete", executionCostBps, modelConfidence,
        rawUnits: executionCostBps === 200 ? "98000000000000000000000" : "98000100000000000000000",
      });
      const admitted = admitExitExecutionCertificate({
        certificate: built.certificate, envelope: P, assetId: built.assetId, clockSec: built.clockSec,
        inputGenerationId: built.certificate.inputGenerationId, observationGenerationId: built.certificate.observationGenerationId,
        request: { requestedNotionalUsd: 100_000, maxCostBps: 200 },
      });
      expect(admitted.state).toBe("observed");
      const result = evalRoutes([
        built.route,
        route({ routeKey: "modeled:duplicate", evidenceKind: "documented-terms", capacityCurve: [pt(100_000, 100_000)] }),
      ], { circulatingUsd: 2_000_000, assetId: built.assetId, clockSec: built.clockSec });
      expect(result.primaryRouteKey).toBe("redemption:issuer");
      expect(result.diversificationBonus).toBe(0);
      expect(result.routes.find((e) => e.routeKey === "modeled:duplicate")!.included).toBe(false);
      const primary = result.routes.find((e) => e.routeKey === "redemption:issuer")!;
      expect(primary.confidenceDimensions!.model.factor).toBe(modelFactor);
      expect(primary.confidenceDimensions!.observation.factor).toBe(0.865);
      expect(primary.confidenceFactor).toBe(confidenceFactor);
      return primary;
    });
    expect(traces[0]!.factorContributions!.cost!.score).toBeCloseTo(0.005, 6);
    expect(traces[1]!.components!.cost).toBe(0);
    expect(traces[1]!.score).toBeLessThanOrEqual(traces[0]!.score!);
  });

  it("scales certificate credit by the share of the current stress ask it measured", () => {
    const lowerBound = certificateRoute({ routeKey: "certificate", certification: "exact-lower-bound", physicalResourceKeys: ["rail:fixture"] });
    const complete = certificateRoute({ routeKey: "certificate", certification: "exact-complete", physicalResourceKeys: ["rail:fixture"] });
    const factorAt = (subject: typeof lowerBound, circulatingUsd: number, routeOverride = subject.route) =>
      evalRoutes([routeOverride], { circulatingUsd, assetId: subject.assetId, clockSec: subject.clockSec })
        .routes.find((e) => e.routeKey === "certificate")!.confidenceFactor;
    expect(factorAt(lowerBound, 2_000_000)).toBeCloseTo(0.85, 10);
    expect(factorAt(complete, 2_000_000)).toBeCloseTo(0.85 + 0.1 * 0.15, 10);
    expect(factorAt(complete, 26_000_000)).toBeCloseTo(0.85 + (0.1 / 1.3) * 0.15, 10);
    expect(factorAt(complete, 2_000_000, { ...complete.route, observationConfidence: "low" as const })).toBeCloseTo(0.6, 10);
  });

  it("retains non-certificate on-chain medium model confidence at 0.75", () => {
    const trace = evalRoutes([route({ modelConfidence: "medium", observationConfidence: "medium" })]).routes[0]!;
    expect(trace.confidenceDimensions!.model.factor).toBe(0.75);
    expect(trace.confidenceDimensions!.observation.factor).toBe(0.85);
    expect(trace.confidenceFactor).toBe(0.75);
  });

  it("floors a zero-capacity route to zero instead of letting an undisclosed cost carry it", () => {
    const zeroCapacity = dexRoute({
      routeKey: "dex:undisclosed-cost", settlementDelaySec: 86_400, modelConfidence: "medium",
      capacityCurve: curve({ executableUsd: 0, completionRatio: 0, executionCostBps: 200 }),
    });
    const trace = evalRoutes([zeroCapacity]).routes.find((e) => e.routeKey === "dex:undisclosed-cost");
    expect(trace).toMatchObject({
      included: false, capacityPoint: { executableUsd: 0 }, components: { cost: 50, capacity: 0 }, score: 0,
      capsApplied: expect.arrayContaining(["zero-executable-capacity"]),
    });
  });

  it("floors a route that fills a vanishing fraction of the stress request", () => {
    const evaluate = (executableUsd: number) =>
      evalRoutes([dexRoute({ routeKey: "dex:thin-depth", capacityCurve: [pt(25_000_000, executableUsd, 200)] })], { circulatingUsd: 1_000_000_000 })
        .routes.find((e) => e.routeKey === "dex:thin-depth");
    expect(evaluate(13.93)).toMatchObject({
      included: false, score: 0, capsApplied: expect.arrayContaining(["immaterial-executable-capacity"]),
    });
    const absoluteFloor = P.policy.semantic.exit.absoluteCapacityBreakpoints.find((p) => p.value > 0 && p.score > 0)!.value;
    const material = evaluate(absoluteFloor);
    expect(material?.score).toBeGreaterThan(0);
    expect(material?.score).toBeLessThanOrEqual(50);
    expect(material?.capsApplied).toContain("insufficient-completion:50");
    expect(material?.capsApplied).not.toContain("immaterial-executable-capacity");
  });

  it("tests materiality before output-value retention", () => {
    const evaluate = (executableUsd: number, outputValueRetention: number) =>
      evalRoutes([dexRoute({
        routeKey: "dex:retained-output", outputValueRetention, capacityCurve: [pt(25_000_000, executableUsd, 125)],
      })], { circulatingUsd: 1_000_000_000 }).routes[0];
    expect(evaluate(100_000, 0.9999)).toMatchObject({ capsApplied: expect.arrayContaining(["insufficient-completion:50"]) });
    expect(evaluate(100_000, 0.9999)?.capsApplied).not.toContain("immaterial-executable-capacity");
    expect(evaluate(99_999, 1)).toMatchObject({ score: 0, capsApplied: ["immaterial-executable-capacity"] });
    expect(evaluate(100_000, 0)).toMatchObject({ score: 0, capsApplied: ["zero-executable-capacity"] });
  });

  it("does not award a diversification benefit off a zero-capacity independent route", () => {
    const primary = route();
    const zeroIndependent = dexRoute({
      routeKey: "dex:zero-capacity-independent",
      failureDomains: ["dex-protocol:independent", "chain:ethereum"], physicalResourceKeys: ["pool:independent"],
      capacityCurve: [pt(1_000_000, 0, 200)],
    });
    const alone = evalRoutes([primary]);
    const withZero = evalRoutes([primary, zeroIndependent]);
    expect(withZero.diversificationBonus).toBe(0);
    expect(withZero.score).toBe(alone.score);
  });

  it("uses Unicode route-key ordering to break equal-score ties independent of route order", () => {
    const first = route({ routeKey: "route:ä", failureDomains: ["redemption-rail:umlaut"], physicalResourceKeys: ["rail:umlaut"] });
    const second = dexRoute({ routeKey: "route:z", failureDomains: ["dex-protocol:z", "chain:ethereum"], physicalResourceKeys: ["pool:z"] });
    const forward = evalRoutes([first, second]);
    expect(forward.primaryRouteKey).toBe("route:z");
    expect(forward.diversificationRouteKey).toBe("route:ä");
    expect(forward.routes.map((e) => e.routeKey)).toEqual(["route:z", "route:ä"]);
    expect(evalRoutes([second, first])).toEqual(forward);
  });

  it("selects the same stress capacity when unequal curve points are reversed", () => {
    const forwardRoute = route({ capacityCurve: [pt(100_000, 80_000, 10), pt(1_000_000, 600_000, 20), pt(10_000_000, 2_000_000, 30)] });
    const forward = evalRoutes([forwardRoute]);
    expect(forward.routes[0].capacityPoint).toMatchObject({ requestedNotionalUsd: 1_000_000, executableUsd: 600_000, completionRatio: 0.6, executionCostBps: 20 });
    expect(evalRoutes([{ ...forwardRoute, capacityCurve: [...forwardRoute.capacityCurve].reverse() }])).toEqual(forward);
  });

  it("projects explicit normalized route facts without route-family access inference", () => {
    expect(projectV9ExitEvaluationRoute(makeNormalizedExitRoute())).toMatchObject({
      access: "whitelisted-onchain", holderEligibility: "whitelisted-primary",
      modelConfidence: "high", settlement: "same-day", outputValueRetention: 1,
    });
  });

  it("falls back to the reviewed settlement horizon when the SLA is null", () => {
    const daysRoute = makeNormalizedExitRoute({
      routeKey: "redemption:generation:days", routeId: "days", routeFamily: "eventual-redemption",
      holderAccess: "retail-open", settlementModel: "bounded-delay", settlementSlaSec: null, scoreEligible: false,
      request: { requestedNotionalUsd: 1_000_000, maxCostBps: 200, settlementHorizonSec: 1_209_600 },
    });
    expect(projectV9ExitEvaluationRoute(daysRoute).settlementDelaySec).toBe(1_209_600);
  });
});

describe("reliable non-atomic redemption credit", () => {
  const redemptionRoute = (o: Partial<V9ExitEvaluationRoute> = {}) => documentedRedemption({ routeKey: "redemption:eventual", routeFamily: "eventual-redemption", ...o });

  it.each(["eventual-redemption", "issuer-redemption", "protocol-redemption"] as const)("credits reliable %s below atomic and never promotes documented zero", (routeFamily) => {
    const r = evalRoutes([redemptionRoute({ routeFamily })]), atomic = evalRoutes([redemptionRoute({ settlement: "atomic", settlementDelaySec: 300, routeFamily: "issuer-redemption", scoreEligible: true })]);
    expect([r.primaryRouteKey, r.routes[0].routeFamily, r.score! > 55, r.score! < atomic.score!]).toEqual(["redemption:eventual", routeFamily, true, true]);
    const z = evalRoutes([redemptionRoute({ routeFamily, capacityCurve: [pt(1_000_000, 0, 200)] })]);
    expect([z.score, z.primaryRouteKey]).toEqual([50, null]);
    expect(z.routes[0]).toMatchObject({ routeFamily, included: false, score: null, exclusionReason: "missing-same-notional-route" });
    expectMissingRoute(z);
  });

  it("discounts slower settlement, excludes unresolved output, and keeps documented capacity non-exhaustive", () => {
    const sameDay = evalRoutes([redemptionRoute()]), days = evalRoutes([redemptionRoute({ settlement: "days", settlementDelaySec: 1_209_600 })]);
    expect([days.score! < sameDay.score!, days.score! > 50, evalRoutes([redemptionRoute({ outputResolved: false })]).score]).toEqual([true, true, 50]);
    for (const u of [0, 1_000]) {
      const c = redemptionRoute({ capacityCurve: [pt(1_000_000, u, 10)] });
      for (const portfolioStatus of ["incomplete", "reviewed-complete"] as const) {
        const r = evalRoutes([c], { portfolioStatus });
        expect([r.score, r.primaryRouteKey, r.reasons.includes("no-viable-exit-path")]).toEqual([50, null, false]);
        expect(r.routes[0]).toMatchObject({ included: false, score: null, exclusionReason: "missing-same-notional-route" });
      }
    }
  });

  it.each([{ observationState: "stale" }, { failureDomains: [] }, { evidenceKind: "measured-executable-depth" }, { lane: "dex" }, { routeFamily: "dex-amm" }] satisfies Partial<V9ExitEvaluationRoute>[])(
    "rejects non-atomic evidence with %j", (overrides) => {
      const valid = evalRoutes([redemptionRoute()]), invalid = evalRoutes([redemptionRoute(overrides)]);
      expect([valid.primaryRouteKey, valid.score! > 50, invalid.primaryRouteKey]).toEqual(["redemption:eventual", true, null]);
      expect(invalid.routes[0]).toMatchObject({ included: false, score: null, exclusionReason: "unsupported-same-notional-route" });
    },
  );
});

describe("Lever 3 issuer/protocol redemption credit", () => {
  it("applies 7-day settlement haircut and keeps score-eligible protocol redemption atomic", () => {
    const sameDay = evalRoutes([documentedRedemption()]), sevenDay = evalRoutes([documentedRedemption({ settlement: "days", settlementDelaySec: 604_800 })]);
    expect([sevenDay.score! < sameDay.score!, sevenDay.score! > 50]).toEqual([true, true]);
    const ap = documentedRedemption({ routeKey: "redemption:protocol-atomic", routeFamily: "protocol-redemption", scoreEligible: true, evidenceKind: "onchain-contract-state", settlement: "atomic", settlementDelaySec: 0 });
    expect(isV9CreditableNonAtomicRedemption({ lane: ap.lane, routeFamily: ap.routeFamily, scoreEligible: ap.scoreEligible, observationState: ap.observationState, outputResolved: ap.outputResolved, coverageClass: ap.coverageClass, evidenceKind: ap.evidenceKind, failureDomainCount: ap.failureDomains.length }, P)).toBe(false);
    const r = evalRoutes([ap]);
    expect([r.primaryRouteKey, r.score! > 50, r.routes[0]?.included]).toEqual(["redemption:protocol-atomic", true, true]);
  });
});

describe("reviewed unquantified fees", () => {
  it.each([{ name: "hchf-like HBAR-denominated dynamic fee", settlement: "immediate" as const, delay: 300 }, { name: "usbd-like coreRate plus 75 bps fee", settlement: "atomic" as const, delay: 0 }])(
    "never reduces conservative credit when $name becomes disclosed", ({ settlement, delay }) => {
      const modeled = route({ scoreEligible: false, coverageClass: "modelled-terms-lower-bound", evidenceKind: "documented-terms", settlement, settlementDelaySec: delay, capacityCurve: curve({ executionCostBps: 200 }) });
      const opaque = evalRoutes([{ ...modeled, feeEvidence: "undisclosed-reviewed" }]), disclosed = evalRoutes([{ ...modeled, feeEvidence: "disclosed-unquantified" }]);
      expect(disclosed.score).toBe(opaque.score);
      expect(disclosed.routes[0]).toMatchObject({ included: true, score: opaque.routes[0]!.score, components: opaque.routes[0]!.components });
    },
  );

  it("does not replace a measured over-budget execution cost with the uncertain-fee assumption", () => {
    const r = evalRoutes([route({ feeEvidence: "disclosed-unquantified", capacityCurve: [pt(1_000_000, 0, 250)] })], { portfolioStatus: "reviewed-complete" });
    expect(r.score).toBe(0); expect(r.routes[0]).toMatchObject({ included: true, score: 0, capacityPoint: { executionCostBps: 250 } });
  });
});

describe("undisclosed-fee routes stay bounded at the portfolio level", () => {
  it.each(["both", "secondary"] as const)("withholds diversification for %s undisclosed fees despite independent routes", (fees) => {
    const routes = [route({ routeKey: "redemption:primary" }), dexRoute({ routeKey: "dex:backup", failureDomains: ["dex-protocol:backup", "chain:ethereum"], physicalResourceKeys: ["pool:backup"] })];
    const disclosed = evalRoutes(routes);
    expect([disclosed.diversificationRouteKey, disclosed.diversificationBonus > 0]).toEqual(["redemption:primary", true]);
    const opaqueRoutes = routes.map((c) => ({ ...c, ...(fees === "both" || c.routeKey === disclosed.diversificationRouteKey ? { feeEvidence: "undisclosed-reviewed" as const } : {}) }));
    const opaque = evalRoutes(opaqueRoutes);
    expect([opaque.diversificationRouteKey, opaque.diversificationBonus, opaque.primaryRouteKey, opaque.score]).toEqual(["redemption:primary", 0, "dex:backup", evalRoutes([opaqueRoutes[1]]).score]);
  });
});

describe("stale exit-route observations", () => {
  const staleFactor = P.policy.semantic.exit.staleObservationConfidenceFactor;
  const atomicDex = (o: Partial<V9ExitEvaluationRoute> = {}) => dexRoute({ settlement: "atomic", execution: "deterministic-onchain", ...o });

  it("derates stale routes and excludes missing observations without inventing exhaustion", () => {
    const current = evalRoutes([atomicDex()]), stale = evalRoutes([atomicDex({ observationState: "stale" })]);
    expect([stale.primaryRouteKey, stale.reasons.includes("missing-runtime-route-evidence"), stale.reasons.includes("no-viable-exit-path"), stale.score! > 0, stale.score! < current.score!, staleFactor > 0 && staleFactor < 1, stale.score! > current.score! * staleFactor * 0.95, stale.score! <= current.score! * staleFactor * 1.05]).toEqual([current.primaryRouteKey, false, false, true, true, true, true, true]);
    const missing = evalRoutes([atomicDex({ observationState: "missing" })], { portfolioStatus: "reviewed-complete" });
    expect([missing.primaryRouteKey, missing.reasons.includes("missing-runtime-route-evidence"), missing.reasons.includes("no-viable-exit-path"), missing.score]).toEqual([null, true, false, 50]);
  });
});

describe("issuer payout output quality", () => {
  it("scores a tracked USDC payout at par like fiat and conservatively discounts a two-output basket", () => {
    const fiatFact = makeNormalizedExitRoute();
    const singleFact = makeNormalizedExitRoute({
      output: {
        ...fiatFact.output, kind: "tracked-stablecoin", assetKeys: ["usdc-circle"],
        valuation: { ...fiatFact.output.valuation!, basis: "price", referenceAssetKey: "usdc-circle" },
      },
    });
    const basketFact = makeNormalizedExitRoute({ output: { ...singleFact.output, assetKeys: ["usdc-circle", "usdt-tether"] } });
    const projected = [fiatFact, singleFact, basketFact].map(projectV9ExitEvaluationRoute);
    expect(projected.map((c) => c.outputQuality)).toEqual(["stable-single", "stable-single", "stable-basket"]);
    const traces = projected.map((c) => evalRoutes([route({
      outputQuality: c.outputQuality, outputValueRetention: c.outputValueRetention, outputResolved: c.outputResolved,
    })]).routes[0]!);
    expect(traces[1].components?.outputAssetQuality).toBe(100);
    expect(traces[1].score).toBe(traces[0].score);
    expect(traces[2].components?.outputAssetQuality).toBe(80);
    expect(traces[1].score! - traces[2].score!).toBeCloseTo(3, 10);
  });
});

describe("cause-aware Exit and max-feasible portfolios", () => {
  it("never loses the previous independent pair when a mutually correlated third route improves", () => {
    const left = indepRoute("a", "left"), right = indepRoute("b", "right");
    const correlated = route({ routeKey: "c", failureDomains: ["left", "right"], physicalResourceKeys: ["c"], capacityCurve: curve({ executionCostBps: 190 }) });
    const before = evalRoutes([left, right, correlated]);
    const after = evalRoutes([left, right, { ...correlated, capacityCurve: BASE_CURVE }]);
    expect(after.score).toBeGreaterThanOrEqual(before.score!);
    expect(after.primaryRouteKey).toBe("a");
    expect(after.diversificationRouteKey).toBe("b");
    expect(evalRoutes([correlated, right, left])).toMatchObject({
      score: before.score, primaryRouteKey: before.primaryRouteKey, diversificationRouteKey: before.diversificationRouteKey,
    });
  });

  it("improving any route never lowers Exit across correlation, 90/headroom and input-order branches", () => {
    for (const seed of [0, 40, 80, 120, 160, 199]) {
      const routes = ["a", "b", "c"].map((routeKey, idx) => route({
        routeKey, failureDomains: idx === 2 ? ["left", "right"] : [idx === 0 ? "left" : "right"],
        physicalResourceKeys: [routeKey],
        capacityCurve: curve({ executionCostBps: Math.min(199, seed + idx * 5) }),
      }));
      const baseline = evalRoutes(routes).score!;
      for (let idx = 0; idx < routes.length; idx++) {
        for (const improvement of [1, 10, 50, 199]) {
          const improved = routes.map((c, i) => i !== idx ? c : {
            ...c, capacityCurve: c.capacityCurve.map((p) => ({ ...p, executionCostBps: Math.max(0, p.executionCostBps - improvement) })),
          });
          const improvedScore = evalRoutes(improved).score;
          expect(improvedScore, `${seed}/${idx}/${improvement}`).toBeGreaterThanOrEqual(baseline);
          expect(evalRoutes([...improved].reverse()).score).toBe(improvedScore);
        }
      }
    }
  });

  it("keeps fee-cause refinement monotone but never exempts same-notional cost admission", () => {
    const backup = indepRoute("backup", "backup", { observationConfidence: "medium" });
    const price = (cause: "C" | "B", overBudget = false) => {
      const missing = gap(cause, "formula");
      const primary = route({
        routeKey: "primary", observationConfidence: "medium", feeEvidence: "disclosed-unquantified",
        factorStatuses: { cost: missing.status }, gaps: [missing.gap],
        capacityCurve: curve((p) => ({ ...p, executionCostBps: overBudget ? p.maxCostBps + 1 : p.executionCostBps })),
      });
      return evalRoutes([primary, backup]);
    };
    const opaque = price("C");
    const publicFormula = price("B");
    expect(publicFormula.score).toBeGreaterThanOrEqual(opaque.score!);
    expect(opaque.diversificationBonus).toBe(0);
    expect(publicFormula.diversificationBonus).toBeGreaterThan(0);
    expect(publicFormula.routes.find((t) => t.routeKey === "primary")).toMatchObject({ rawSameNotionalCostBps: null, components: { cost: null } });
    const overBudget = price("B", true);
    expect(overBudget.routes.find((t) => t.routeKey === "primary")!.included).toBe(false);
    expect(overBudget.diversificationBonus).toBe(0);
  });

  it("uses stable equal-score keys over 64 candidates and rejects unproven overflow without truncation", () => {
    const candidates = Array.from({ length: 64 }, (_, i) => indepRoute(`r:${String(i).padStart(2, "0")}`, `domain:${i}`, {
      observationConfidence: "medium", physicalResourceKeys: [`resource:${i}`],
    }));
    const first = evalRoutes(candidates);
    expect(first.primaryRouteKey).toBe("r:00");
    expect(first.diversificationRouteKey).toBe("r:01");
    expect(evalRoutes([...candidates].reverse()).score).toBe(first.score);
    expect(() => evalRoutes([...candidates, route({ routeKey: "r:64" })])).toThrow("route-inventory-over-limit");
  });

  it.each(["A", "B"] as const)("omits %s holder/fee/confidence gaps while preserving measured restrictions", (cause) => {
    const missing = gap(cause, "gap");
    const unknown = route({
      holderEligibility: "unknown", observationConfidence: "unknown", modelConfidence: "unknown",
      capacityEvidenceTier: "unknown", feeEvidence: "disclosed-unquantified",
      factorStatuses: {
        holderEligibility: missing.status, observationConfidence: missing.status,
        executionConfidence: missing.status, capacityEvidenceTier: missing.status, cost: missing.status,
      },
      gaps: [missing.gap],
    });
    const trace = evalRoutes([unknown]).routes[0]!;
    expect(trace.confidenceFactor).toBe(1);
    expect(trace.components!.cost).toBeNull();
    expect(trace.rawSameNotionalCostBps).toBeNull();
    expect(trace.confidenceDimensions!.capacityMethod).toMatchObject({ cause, factor: 1 });

    const restricted = evalRoutes([route({
      ...unknown, access: "manual", holderEligibility: "issuer-discretionary",
      factorStatuses: { ...unknown.factorStatuses, holderEligibility: undefined },
      queueDepthUsd: 10_000_000, dailyLimitUsd: 1_000_000, minRedeemUsd: 1_000_000,
    })]).routes[0]!;
    expect(restricted.capsApplied).toContain("minimum-redeem:0.75");
    expect(restricted.score).toBeLessThan(trace.score!);
  });

  it.each(["C", "U"] as const)("prices unknown %s subfactors at 50 while retaining their cause", (cause) => {
    const missing = gap(cause, "gap");
    const trace = evalRoutes([route({
      observationConfidence: "unknown", holderEligibility: "unknown", capacityEvidenceTier: "unknown",
      capacityCurve: curve({ executionCostBps: 200 }),
      factorStatuses: {
        observationConfidence: missing.status, holderEligibility: missing.status,
        cost: missing.status, capacityEvidenceTier: missing.status,
      },
      gaps: [missing.gap],
    })]).routes[0]!;
    expect(trace.confidenceDimensions!.observation.factor).toBe(0.6);
    expect(trace.confidenceDimensions!.capacityMethod).toMatchObject({ factor: 0.75, cause });
    expect(trace.components).toMatchObject({ access: 50, cost: 50, capacity: 76, outputAssetQuality: 100 });
    expect(trace.capsApplied.some((cap) => cap.startsWith("fee-evidence:"))).toBe(false);
  });

  it.each(["C", "U"] as const)("preserves published %s factor causes with cause-neutral whole-Exit pricing", (cause) => {
    const capacity = gap("U", "capacity");
    const cost = gap(cause, "cost");
    const result = evalRoutes([route({
      observationState: "missing", status: capacity.status, capacityCurve: [],
      factorStatuses: { capacity: capacity.status, cost: cost.status }, gaps: [capacity.gap, cost.gap],
    })]);
    expect(result.limitedEvidenceCauses).toEqual(cause === "C" ? ["C", "U"] : ["U"]);
    expect(result.score).toBe(50);
    expect(result.causeGapIds).toEqual(["capacity", "cost"]);
  });

  it.each(["C", "U"] as const)("prices only uncovered supply at the %s unknown value", (cause) => {
    const missing = gap(cause, "partial-census");
    for (const coveredShare of [0, 0.6, 0.995]) {
      const result = evalExit({
        circulatingUsd: 20_000_000, portfolioStatus: "incomplete", portfolioFactStatus: missing.status,
        verifiedNoPoolsSupplyShare: coveredShare, gaps: [missing.gap], routes: [],
      });
      expect(result.score).toBeCloseTo((1 - coveredShare) * P.policy.semantic.unknownQuality.exit[cause], 2);
      expect(result.limitedEvidenceCauses).toEqual([cause]);
      expect(result.reasons).not.toContain("no-viable-exit-path");
    }
  });

  it("never admits A-stale history as current capacity or as a charged floor", () => {
    const missing = gap("A", "stale");
    const result = evalRoutes([route({ observationState: "stale", status: missing.status, factorStatuses: { capacity: missing.status }, gaps: [missing.gap] })]);
    expect(result).toMatchObject({ score: null, aggregationDisposition: "excluded-a-b", primaryRouteKey: null, limitedEvidenceCauses: [] });
    expect(result.routes[0]!.capacityPoint).toBeNull();
    expect(evalRoutes([route({ observationState: "stale" })]).routes[0]!.confidenceFactor).toBe(0.6);
  });

  it("keeps an admitted exhaustive zero at zero even when A/B alternatives are unavailable", () => {
    const missing = gap("B", "alternative");
    const zero = route({ capacityCurve: curve({ executableUsd: 0, completionRatio: 0 }) });
    const alternative = route({ routeKey: "missing", observationState: "missing", status: missing.status, factorStatuses: { capacity: missing.status }, gaps: [missing.gap] });
    const result = evalRoutes([zero, alternative]);
    expect(result.score).toBe(0);
    expect(result.reasons).toContain("no-viable-exit-path");
  });

  it.each(["A", "B", "C", "U"] as const)("retains unknown Exit for negligible DEX capacity and an unmeasured %s rail", (cause) => {
    const missing = gap(cause, "unavailable-rail");
    const unavailable = route({
      routeKey: "redemption:unavailable", observationState: "missing", status: missing.status,
      factorStatuses: { capacity: missing.status }, gaps: [missing.gap], capacityCurve: [],
    });
    const baseline = evalRoutes([unavailable]);
    const emptyInventoryScore = evalRoutes([], { portfolioStatus: "reviewed-complete", portfolioFactStatus: missing.status, gaps: [missing.gap] }).score;
    for (const executableUsd of [0, 1, 9_999]) {
      const tiny = dexRoute({
        routeKey: "dex:xgz-goldzip",
        capacityCurve: curve((p) => ({
          ...p, executableUsd: Math.min(executableUsd, p.requestedNotionalUsd),
          completionRatio: Math.min(executableUsd / p.requestedNotionalUsd, 1),
        })),
      });
      for (const routes of [[tiny, unavailable], [unavailable, tiny]]) {
        const result = evalRoutes(routes);
        expect(result).toMatchObject({
          score: baseline.score, aggregationDisposition: baseline.aggregationDisposition,
          limitedEvidenceCauses: baseline.limitedEvidenceCauses, primaryRouteKey: null, supportedComponentKeys: [],
        });
        expect(result.causeGapIds).toContain(missing.gap.gapId);
        expectMissingRoute(result);
        expect(result.routes.find((t) => t.routeKey === tiny.routeKey)).toMatchObject({ score: 0, included: false, capacityPoint: { executableUsd } });
      }
      const exhausted = evalRoutes([tiny, route({ capacityCurve: tiny.capacityCurve })], { portfolioStatus: "reviewed-complete" });
      expect(exhausted.score).toBe(0);
      expect(exhausted.reasons).toContain("no-viable-exit-path");
      expect(evalRoutes([{ ...tiny, capacityCurve: BASE_CURVE, outputValueRetention: 0 }, unavailable]).score).toBe(0);
      expect(evalRoutes([tiny]).score).toBe(50);
      expect(evalRoutes([tiny], { portfolioStatus: "reviewed-complete" }).score).toBe(0);

      const inventory = evalRoutes([tiny], { portfolioStatus: "reviewed-complete", portfolioFactStatus: missing.status, gaps: [missing.gap] });
      expect(inventory.score).toBe(emptyInventoryScore);
      expect(inventory.reasons).not.toContain("no-viable-exit-path");
    }
  });

  it.each(["C", "U"] as const)("does not turn a bounded %s empty census into measured exhaustion", (cause) => {
    const missing = gap(cause, "unavailable-census");
    const result = evalRoutes([], { portfolioStatus: "reviewed-complete", portfolioFactStatus: missing.status, gaps: [missing.gap] });
    expect(result.score).toBe(P.policy.semantic.unknownQuality.exit[cause]);
    expect(result.limitedEvidenceCauses).toEqual([cause]);
    expect(result.reasons).not.toContain("no-viable-exit-path");
  });

  it("caps cause-U unavailable Exit at priorVerifiedEmptyExitCeiling without fabricating no-viable-exit-path (v10.50)", () => {
    const missing = gap("U", "unavailable-census");
    const ceiling = { scoreCeiling: 0, verifiedAtSec: 1_795_000_000, sourceGenerationId: "dex-liquidity-1795000000", maxAgeSec: 172_800 };
    const base = { portfolioStatus: "incomplete" as const, portfolioFactStatus: missing.status, gaps: [missing.gap] };
    expect(evalRoutes([], base).score).toBe(50);
    const capped = evalRoutes([], { ...base, priorVerifiedEmptyExitCeiling: ceiling });
    expect(capped).toMatchObject({ score: 0, aggregationDisposition: "included", limitedEvidenceCauses: ["U"] });
    expect(capped.reasons).toContain("missing-same-notional-route");
    expect(capped.reasons).not.toContain("no-viable-exit-path");
    const recovered = evalRoutes([route()], { priorVerifiedEmptyExitCeiling: ceiling });
    expect(recovered.score).toBeGreaterThan(0);
    expect(recovered.primaryRouteKey).not.toBeNull();
  });
});

describe("bounded settlement subfactors", () => {
  it("retains live capacity and output while bounding an unresolved completion term", () => {
    const candidate = route({
      scoreEligible: false, settlementBoundUnproven: true, settlement: "queued",
      settlementDelaySec: 30 * 86_400, coverageClass: "exact-lower-bound",
    });
    expect(evalRoutes([candidate]).routes[0]).toMatchObject({
      included: true, score: 70, components: { settlement: 50, capacity: 76, outputAssetQuality: 100 },
    });
    const unsupportedOutput = evalRoutes([{ ...candidate, outputResolved: false }]);
    expect(unsupportedOutput.primaryRouteKey).toBeNull();
    expect(unsupportedOutput.routes[0]!.exclusionReason).toBe("unresolved-exit-output");
  });

  it("excludes physical-delivery routes with not-applicable USD capacity without dollar credit or unresolved-output reasons", () => {
    const settlementGap = gap("C", "physical-settlement");
    const naCap = { applicability: { state: "not-applicable" as const, policyRuleId: "v9.exit.physical-delivery-capacity", rationale: "Physical delivery.", gapId: null }, observationState: "known" as const, evidenceRefIds: ["ev:physical"], gapIds: [] as string[] };
    const basePhysical = makeNormalizedExitRoute({
      routeKey: "redemption:gen:redemption:gold:offchain-issuer", routeId: "redemption:gold:offchain-issuer", sourceGenerationId: "gen",
      routeFamily: "eventual-redemption", holderAccess: "institutional-eligible", executionModel: "discretionary", executionCertainty: "conditional",
      modelConfidence: "low", observationConfidence: "low", capacityEvidenceTier: "documented", observationHistory: null, coverageClass: "diagnostic",
      capacityScoringHorizon: "eventual", settlementModel: "bounded-delay", settlementSlaSec: null, queueDepthUsd: null, dailyLimitUsd: null, minRedeemUsd: null,
      settlementEvidenceRefIds: ["ev:physical"], physicalResourceKeys: ["issuer:gold"], status: naCap, factorStatuses: { capacity: naCap, settlement: settlementGap.status },
      scoreEligible: false, request: null, capacityCurve: [], failureDomains: [{ kind: "redemption-rail", key: "gold" }],
      output: { status: { applicability: { state: "required", policyRuleId: "v9.exit.output-valuation", rationale: null, gapId: null }, observationState: "known", evidenceRefIds: ["ev:physical-out"], gapIds: [] }, kind: "physical-commodity-delivery", sameNotionalEligible: false, assetKeys: ["commodity:xau"], basketWeights: [], valuation: null },
    });
    const projectedPhysical = projectV9ExitEvaluationRoute(basePhysical);
    expect(projectV9ExitEvaluationRoute({ ...basePhysical, holderAccess: "issuer-only" })).toMatchObject({ access: "manual", holderEligibility: "issuer-discretionary" });
    expect(projectedPhysical).toMatchObject({ applicability: "not-applicable", outputResolved: false });
    const reqMissing = gap("U", "req-cap").status;
    expect(projectV9ExitEvaluationRoute({ ...basePhysical, status: reqMissing, output: { ...basePhysical.output, kind: "fiat", sameNotionalEligible: undefined } }).applicability).toBe("required");
    expect(projectV9ExitEvaluationRoute({ ...basePhysical, status: reqMissing, factorStatuses: { capacity: { ...naCap, applicability: { ...naCap.applicability, policyRuleId: "v9.other" } } } }).applicability).toBe("required");
    const alone = evalRoutes([projectedPhysical], { portfolioStatus: "reviewed-complete", gaps: [settlementGap.gap] });
    expect(alone).toMatchObject({ score: 50, aggregationDisposition: "included", primaryRouteKey: null, limitedEvidenceCauses: ["U"], causeGapIds: [] });
    expect(alone.reasons).not.toContain("unresolved-exit-output");
    expect(alone.routes[0]).toMatchObject({ included: false, score: null, scoringDisposition: "not-applicable", effectiveScoringWeight: 0, exclusionReason: null, cause: null, causeGapIds: [] });
    const usd = dexRoute({ routeKey: "dex:gold:usdc" });
    expect(evalRoutes([usd, projectedPhysical])).toMatchObject({ score: evalRoutes([usd]).score, primaryRouteKey: usd.routeKey });
  });
});

const evaluateInventory = (routes: V9ExitEvaluationRoute[], portfolioStatus: ExitInput["portfolioStatus"] = "reviewed-complete") =>
  evalRoutes(routes, { portfolioStatus });
const point = (executableUsd: number) => pt(1_000_000, executableUsd);

describe("Exit exhaustion requires an exhaustive measurement", () => {
  const exhaustRoute = (executableUsd: number, overrides: Partial<V9ExitEvaluationRoute> = {}) =>
    makeExitRoute({ capacityCurve: [point(executableUsd)], ...overrides });

  it("excludes an exact-complete tiny redemption from recovery when the inventory is incomplete", () => {
    const missing = gap("U", "unavailable-census");
    const result = evalRoutes([exhaustRoute(1)], { portfolioFactStatus: missing.status, gaps: [missing.gap] });
    expect(result).toMatchObject({ score: 50, primaryRouteKey: null, supportedComponentKeys: [] });
    expect(result.routes[0]).toMatchObject({ included: false, effectiveScoringWeight: 0, capacityPoint: { executableUsd: 1 } });
  });

  it("separates unexhaustive bounds, documented zeros, exact-complete measurements, and stale exhaustion", () => {
    for (const usd of [0, 667.62]) {
      const lb = evaluateInventory([exhaustRoute(usd, { coverageClass: "exact-lower-bound" })]);
      expect(lb.score).toBe(50); expectMissingRoute(lb); expect(lb.routes[0]!.capsApplied).not.toContain("zero-executable-capacity");
      const exact = evaluateInventory([exhaustRoute(usd)]);
      expect([exact.score, exact.routes[0]!.included]).toEqual([0, true]); expect(exact.reasons).toContain("no-viable-exit-path");
    }
    const doc = evaluateInventory([exhaustRoute(0, { scoreEligible: false, evidenceKind: "documented-terms", observationConfidence: "low", modelConfidence: "low" })]);
    expect(doc.score).toBe(50); expectMissingRoute(doc);
    const [known, stale] = (["known", "stale"] as const).map((observationState) => evaluateInventory([exhaustRoute(0, { observationState })])) as [V9ExitEvaluationResult, V9ExitEvaluationResult];
    expect([known.score, stale.score]).toEqual([0, 0]);
    expect(stale.reasons).toContain("no-viable-exit-path"); expect(stale.reasons).not.toContain("missing-same-notional-route");
    expect(stale.routes[0]).toMatchObject({ included: true, score: 0, capacityPoint: { executableUsd: 0 }, capsApplied: expect.arrayContaining(["zero-executable-capacity", "observation:stale"]) });
  });

  it("credits material lower bounds, preserves materiality boundary, and keeps weak credit below unknown", () => {
    const mat = evaluateInventory([exhaustRoute(1_000_000, { coverageClass: "exact-lower-bound" })]);
    expect([mat.score! > 50, mat.primaryRouteKey, mat.routes[0]!.capacityPoint!.executableUsd]).toEqual([true, "redemption:issuer", 1_000_000]);
    const bnd = evaluateInventory([exhaustRoute(10_000, { coverageClass: "exact-lower-bound", outputValueRetention: 0.9999 })]);
    expect(bnd.routes[0]).toMatchObject({ included: true, capacityPoint: { executableUsd: 9_999 } });
    expect([bnd.score! > 0, bnd.score! < 50, bnd.routes[0]!.capsApplied.includes("insufficient-completion:50")]).toEqual([true, true, true]);
    const wk = evaluateInventory([exhaustRoute(100_000, { coverageClass: "exact-lower-bound", observationConfidence: "low", modelConfidence: "low", settlement: "queued", settlementDelaySec: 30 * 86_400 })]);
    expect([wk.score! > 0, wk.score! < 50, wk.reasons.includes("missing-same-notional-route"), wk.reasons.includes("no-viable-exit-path")]).toEqual([true, true, false, false]);
    expect(wk.routes[0]).toMatchObject({ included: true, capacityPoint: { executableUsd: 100_000 } });
  });

  it("keeps admitted measured zero over unmeasured alternatives and separates unavailable certificates and empty inventories", () => {
    for (const alternative of [
      { coverageClass: "exact-lower-bound" as const }, { scoreEligible: false, lane: "dex" as const, routeFamily: "dex-amm" as const },
      { executionModelId: "unreviewed-model" }, { outputResolved: false },
    ]) {
      const r = evaluateInventory([exhaustRoute(0), exhaustRoute(0, { routeKey: "redemption:alternative", ...alternative })]);
      expect([r.score, r.primaryRouteKey, r.routes.find((x) => x.routeKey === "redemption:alternative")!.included]).toEqual([0, "redemption:issuer", false]);
    }
    const u = evaluateInventory([makeExitRoute({ executionModelId: "unreviewed-model" })]);
    expect(u.score).toBe(50); expectMissingRoute(u);
    const e = evaluateInventory([], "reviewed-complete"), i = evaluateInventory([], "incomplete");
    expect([e.score, e.reasons, i.score, i.reasons]).toEqual([0, ["no-viable-exit-path"], 50, ["missing-same-notional-route"]]);
  });
});

describe("v10.70 parent Exit", () => {
  it("caps parent routes, prefers healthy zero ties, keeps independent uncapped, guards U50", () => {
    const o = { serialParentExitCeilings: new Map([["p", 62]]), wrapperParentByAssetId: new Map([["w", ["p"]]]) };
    const dr = (k: string, out: string, ch: string, x = {}) => dexRoute({ routeKey: k, outputAssetKeys: [out], failureDomains: [`chain:${ch}`, `dex-protocol:${ch}`], physicalResourceKeys: [k], ...x });
    const red = makeExitRoute({ routeKey: "red:p", outputAssetKeys: ["p"], failureDomains: ["chain:ethereum", "redemption-rail:v"], physicalResourceKeys: ["r:1"] });
    const r = evalRoutes([red, dr("d:p", "asset:p", "arbitrum"), dr("d:w", "w", "base"), dr("d:d", "usdc", "optimism", { capacityCurve: [pt(1e6, 100)] })], o);
    expect(r).toMatchObject({ score: 62, diversificationBonus: 0 }); expect(r.reasons).toContain("correlated-exit-routes");
    for (const k of ["red:p", "d:p", "d:w"]) expect(r.routes.find((x) => x.routeKey === k)).toMatchObject({ score: 62, capsApplied: expect.arrayContaining(["parent-exit-ceiling"]) });
    const mix = evalRoutes([red, dr("d:u", "usdc", "optimism", { routeId: "composed:c->p->u" })], o);
    expect([mix.primaryRouteKey, mix.diversificationBonus > 0, mix.reasons.includes("correlated-exit-routes"), mix.routes.find((x) => x.routeKey === "d:u")!.capsApplied.includes("parent-exit-ceiling")]).toEqual(["d:u", true, false, false]);
    const dead = makeExitRoute({ routeKey: "a:dead", capacityCurve: [pt(1e6, 0)], failureDomains: ["chain:ethereum", "redemption-rail:z"], physicalResourceKeys: ["r:0"] });
    const z = evalRoutes([dead, red], { serialParentExitCeilings: new Map([["p", 0]]) });
    expect([z.score, z.primaryRouteKey, z.reasons.includes("no-viable-exit-path"), z.routes.find((x) => x.routeKey === "red:p")!.capsApplied.includes("parent-exit-ceiling")]).toEqual([0, "red:p", false, true]);
    expect(evalRoutes([], { portfolioStatus: "incomplete", serialParentExitCeilings: new Map([["p", 30]]) }).score).toBe(50);
  });

  it("never double-sums co-located Fluid Liquidity Layer pools", () => {
    const [eK, aK] = [buildFluidLiquidityLayerResourceKey("ethereum")!, buildFluidLiquidityLayerResourceKey("arbitrum")!];
    expect(projectV9ExitEvaluationRoute(makeNormalizedExitRoute({ physicalResourceKeys: ["p:1", eK] })).physicalResourceKeys).toContain(eK);
    const f = (k: string, ch: string, p: string, u: number, ks: string[]) => dexRoute({ routeKey: k, capacityCurve: [pt(1e7, u, 15)], failureDomains: [`chain:${ch}`, `dex-protocol:${p}`], physicalResourceKeys: ks });
    const [e1, e2, a1, c1] = [f("f:e1", "ethereum", "fluid", 775e4, ["p:1", eK]), f("f:e2", "ethereum", "fluid", 75e5, ["p:2", eK]), f("f:a1", "arbitrum", "fluid", 4e6, ["p:3", aK]), f("c:e1", "ethereum", "curve", 372e3, ["p:4"])];
    const q = { requestedNotionalUsd: 1e7, maxCostBps: 200, comparisonWindowSec: 86_400, rawSupplyRequestUsd: 1e7 };
    const cap = (rs: V9ExitEvaluationRoute[]) => resolveV9DistinctExitCapacity(rs, q, P).valuedExecutableUsd;
    const div = (rs: V9ExitEvaluationRoute[]) => evaluateV9Exit({ circulatingUsd: 1e8, routes: rs }, P).diversificationBonus;
    expect([cap([e1, e2]), cap([e1, e2, a1]), cap([e1, e2, c1]), div([e1, e2]), div([e1, a1])]).toEqual([775e4, 1175e4, 8122e3, 0, 0]);
  });
});
